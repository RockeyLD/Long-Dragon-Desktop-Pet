'use strict';

/* ============================================================
   行为逻辑：一只会走会飞的龙，有活动周期 + 九种动作
   ── 两个阶段交替：活跃期（走、冲刺、喷火、蹦、起飞）↔ 安静期（歇、睡、蹲、张望）
   ── 每个动作的时长、速度、方向都不固定，不会看起来像循环录像
   纯函数、不依赖 Electron，可脱离界面跑单测。
   坐标 = 窗口左上角的屏幕坐标；bounds.maxY 就是「地面」。
   飞行（fly）是唯一会离开地面的动作：在整块屏幕里折线巡航，
   飞完交给重力落回地面，所以看起来是「起飞 → 乱飞一圈 → 落回地上」。
   ============================================================ */

const GRAVITY = 1600; // px/s²
const HOP_SPEED = 430; // 起跳初速 → 峰值约 58px
// 飞完落下来不是自由落体：张开翅膀滑下来，下落速度封顶。
// 否则从几十米高（按屏幕算）直接砸下来，看着就像「它根本不会飞，只是被扔下去了」
const GLIDE_SPEED = 240; // px/s，滑翔时允许的最大下降速度

// 飞行：活跃期飞得急，安静期慢悠悠地飘
const FLY_SPEED = { active: [190, 320], quiet: [95, 155] };
const FLY_WP_REACH = 28; // 离航点这么近就算到了
// 巡航时离地至少保留竖直活动范围的 30% —— 贴着地面「飞」看起来就是掉下来了
const FLY_FLOOR_RATIO = 0.3;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rand = (a, b, rng) => a + rng() * (b - a);
const lerp = (a, b, t) => a + (b - a) * t;

// ---------------------------------------------------------------- 爬墙
// 吸附在屏幕左/右边缘或顶上爬。墙上没有重力也没有腾空：fly/hop 不出现，
// 离墙 = 整只掉下来，由主进程把坐标换算好再交给 fall()。
// 墙上坐标跟地面同一个口径：「龙身」坐标（沿墙那根轴 = 龙身起点，垂直那根由 at 钉死）。
// 左右墙 along = 龙身 y（x 由主进程钉在屏幕边），顶上 along = 龙身 x。
// bounds.wall = { side, at, min, max }，min/max 也是龙身坐标 ——
// 窗口沿墙方向比龙长一个射程，窗口坐标 = 龙身坐标 - along，这一步只在主进程做。
const WALL_WEIGHTS = {
  active: {
    walk: 0.4,
    look: 0.14,
    rest: 0.12,
    dash: 0.12,
    crouch: 0.08,
    stretchHead: 0.05,
    stretchBody: 0.05,
    stretchTail: 0.04,
    breathe: 0.07,
  },
  quiet: {
    rest: 0.34,
    look: 0.24,
    crouch: 0.18,
    walk: 0.12,
    stretchHead: 0.04,
    stretchBody: 0.04,
    stretchTail: 0.04,
  },
};
const WALL_STAY = [10000, 24000]; // 在墙上待多久自己掉下来（用户要求：顶上待一会儿要掉）
const WALL_AIR_GAP = 46; // 飞行时离屏幕边这么近才算「贴着边飞」
// 贴边要「停住」这么久才吸：一掠而过不算，真贴着边飞才吸。
// 以前是每帧 2% 的骰子 → 平均要愣 0.8 秒、最坏两秒才吸上，这就是「吸附有延迟」。
const WALL_STICK_DWELL = 210; // ms
// 甩出去之后的「撞击窗口」：这段时间内任何一帧碰到墙/天花板都立刻吸，落地也不算窗口结束。
// 平着甩（lift0 = 0）第一帧就判定落地、thrown 被清掉，原来「撞墙即吸」的判定永远走不到，
// 结果就是龙撞到边先弹一下、再自己扑墙才吸上 —— 用户看到的「愣一下」。
const SLAM_WINDOW = 1500; // ms
const WALL_COOLDOWN = 15000; // 下墙后这么久之内不再自动吸墙，防止反复横跳
const WIND_DRAG = 0.55; // 抛体水平风阻（每秒衰减比例）
const LEAP_JUMP = [520, 760]; // 扑墙起跳初速 → 跳起约 84~180px 的扑击弧线
const LEAP_VX_MIN = 420; // 扑墙水平初速下限：贴边瞬间就能触发撞墙吸附
const LEAP_VX_MAX = 1600; // 上限：超大屏（外接显示器）扑远边也不至于温柔得滑稽

// 伸展：头 / 身子 / 尾巴 轮流「抬起来 → 砸下去」，动作全部由渲染层变形完成，
// 主进程只负责选哪一段伸、伸多久（顺便把窗口撑高一点，不然抬起来就被上边缘切掉）
const STRETCH = ['stretchHead', 'stretchBody', 'stretchTail'];

const PHASES = {
  active: {
    min: 16000,
    max: 38000,
    weights: {
      walk: 0.26,
      fly: 0.15,
      dash: 0.12,
      breathe: 0.11,
      look: 0.09,
      hop: 0.06,
      leapWall: 0.06,
      crouch: 0.05,
      rest: 0.04,
      stretchHead: 0.06,
      stretchBody: 0.06,
      stretchTail: 0.05,
    },
  },
  quiet: {
    min: 9000,
    max: 24000,
    weights: {
      rest: 0.25,
      look: 0.16,
      sleep: 0.14,
      crouch: 0.11,
      walk: 0.1,
      fly: 0.07,
      breathe: 0.06,
      stretchHead: 0.06,
      stretchBody: 0.05,
      stretchTail: 0.05,
    },
  },
};

const STATES = [
  'walk',
  'look',
  'hop',
  'rest',
  'sleep',
  'breathe',
  'dash',
  'crouch',
  'fly',
  'leapWall',
  'stretchHead',
  'stretchBody',
  'stretchTail',
];

// 「活着」的动作：会动或有明显动静。歇/睡/蹲算静止
const LIVELY = {
  walk: 1,
  look: 1,
  hop: 1,
  leapWall: 1,
  dash: 1,
  breathe: 1,
  fly: 1,
  stretchHead: 1,
  stretchBody: 1,
  stretchTail: 1,
};
const STILL_QUIET_LIMIT = 10000; // 静止超过这么久，强制起来活动一下

function pickWeighted(weights, rng) {
  let total = 0;
  for (const k in weights) total += weights[k];
  let r = rng() * total;
  for (const k in weights) {
    r -= weights[k];
    if (r <= 0) return k;
  }
  return Object.keys(weights)[0];
}

function createRoam(rng) {
  return {
    dir: -1, // 往哪边走（-1 左 / 1 右）
    facing: -1, // -1 头朝左（原图方向）／1 头朝右
    vx: 0,
    speed: 30,
    state: 'walk',
    stateUntil: 0,
    stateDuration: 0,
    justEntered: true,
    lastLivelyAt: 0,
    phase: 'active',
    phaseUntil: 0,
    lift: 0, // 离地高度（>= 0）
    liftV: 0, // 垂直速度，正 = 上升
    inAir: false,
    glide: false, // 空中是「主动滑下来」还是「自由落体」
    // 飞行：flyX/flyY 是窗口左上角的浮点坐标，flyWps 是一串折线航点
    flyX: null,
    flyY: null,
    flyVx: 0,
    flyVy: 0,
    flySpeed: 200,
    flyWps: [],
    flyT: 0,
    orbit: null, // 非空 = 这次飞行是绕圈：'pending' 待布置 / {cx,cy,r,theta,omega}
    wasFlying: false,
    // 爬墙：null = 在地上；'left' / 'right' / 'top' = 吸在哪面墙上
    wall: null,
    wallPos: 0, // 龙身沿墙起点（屏幕 y 或 x），不是窗口坐标
    wallUntil: 0, // 什么时候自己掉下来
    wallCooldownUntil: 0, // 下墙后多久之内不再自动吸墙
    thrown: false, // 被甩出去的抛体飞行中（撞墙/顶会吸附，落地恢复）
    slamUntil: 0, // 甩出去的撞击窗口：这段期间碰到墙/天花板都立刻吸（落地也算）
    edgeSince: 0, // 从什么时候开始贴着屏幕边飞（贴够 WALL_STICK_DWELL 才吸）
    rng: typeof rng === 'function' ? rng : Math.random,
  };
}

// 进入某个动作，并随机一个持续时间
function enterState(roam, now, key) {
  const calm = roam.phase === 'quiet';
  roam.state = key;
  roam.justEntered = true;

  switch (key) {
    case 'walk':
      roam.speed = calm ? rand(13, 22, roam.rng) : rand(24, 44, roam.rng);
      // 偶尔换个方向起走，别老是同一条路线
      if (roam.rng() < 0.3) roam.dir = -roam.dir;
      roam.stateDuration = rand(2200, 6000, roam.rng);
      break;
    case 'dash':
      // 冲刺：短、快，方向锁定（不中途掉头，不然像抽搐）
      roam.speed = calm ? rand(78, 106, roam.rng) : rand(132, 196, roam.rng);
      roam.stateDuration = rand(600, 1250, roam.rng);
      break;
    case 'breathe':
      // 站定喷火，让渲染层有足够时间把火喷出去
      roam.stateDuration = rand(900, 1800, roam.rng);
      break;
    case 'crouch':
      roam.stateDuration = rand(800, 2000, roam.rng);
      break;
    case 'look':
      // 站住张望，通常顺便把身子转过来
      if (roam.rng() < 0.6) roam.dir = -roam.dir;
      roam.stateDuration = rand(700, 1700, roam.rng);
      break;
    case 'hop':
      roam.stateDuration = rand(700, 1200, roam.rng);
      break;
    case 'leapWall':
      // 扑墙全程：起跳 → 弧线飞向屏幕边 → 撞上吸附（吸附后由墙逻辑接管）
      roam.stateDuration = rand(1100, 1800, roam.rng);
      break;
    case 'stretchHead':
    case 'stretchBody':
    case 'stretchTail':
      // 一个完整的「抬—砸—回弹」约 0.66 秒，所以时长按 2~5 次给
      roam.stateDuration = rand(1500, 3400, roam.rng);
      break;
    case 'fly':
      // 起飞：一口气飞一小段，途中经过 2~4 个随机航点
      roam.flySpeed = rand(...(calm ? FLY_SPEED.quiet : FLY_SPEED.active), roam.rng);
      roam.flyWps = [];
      roam.flyVx = 0;
      roam.flyVy = 0;
      roam.flyT = 0;
      // 有 40% 的起飞是「空中绕圈」而不是折线巡航
      roam.orbit = roam.rng() < 0.4 ? 'pending' : null;
      const span = calm ? rand(2200, 4200, roam.rng) : rand(2600, 6500, roam.rng);
      // 绕圈要多给点时间，不然刚进圈就该落地了，等于白转
      roam.stateDuration = roam.orbit ? span * 1.4 : span;
      break;
    case 'rest':
      roam.stateDuration = rand(1000, 2800, roam.rng);
      break;
    case 'sleep':
      roam.stateDuration = rand(3500, 7500, roam.rng);
      break;
    default:
      roam.stateDuration = rand(1000, 2000, roam.rng);
  }
  roam.stateUntil = now + roam.stateDuration;
  if (LIVELY[key]) roam.lastLivelyAt = now;
}

function nextState(roam, now) {
  if (roam.phaseUntil === 0) {
    roam.phase = 'active';
    roam.phaseUntil = now + rand(PHASES.active.min, PHASES.active.max, roam.rng);
    enterState(roam, now, 'walk');
    return;
  }
  if (now >= roam.phaseUntil) {
    roam.phase = roam.phase === 'active' ? 'quiet' : 'active';
    const cfg = PHASES[roam.phase];
    roam.phaseUntil = now + rand(cfg.min, cfg.max, roam.rng);
  }
  let key = pickWeighted(PHASES[roam.phase].weights, roam.rng);
  // 同一个动作不连着来两次，中间夹个别的（冲刺完顺势喘口气）
  if (roam.state === key && (key === 'dash' || key === 'breathe' || key === 'hop' || key === 'fly' || key === 'leapWall')) {
    key = 'look';
  }
  // 刚被从墙上扯下来/自己掉下来不久：别马上又扑回去
  if (key === 'leapWall' && now < roam.wallCooldownUntil) key = 'walk';
  // 刚伸过同一处就别马上再伸同一处，换个部位
  if (roam.state === key && key.indexOf('stretch') === 0) {
    key = STRETCH[(STRETCH.indexOf(key) + 1) % STRETCH.length];
  }
  // 歇太久会像死机：静止超过 10 秒就强制张望或走两步
  if (!LIVELY[key] && now - roam.lastLivelyAt > STILL_QUIET_LIMIT) {
    key = roam.rng() < 0.4 ? 'look' : roam.rng() < 0.6 ? 'walk' : 'fly';
  }
  enterState(roam, now, key);
}

// 被戳：原地蹦一下（脚下还是同一块地，不会飘走）。墙上的龙不蹦 —— 墙上没有腾空这回事
function hop(roam) {
  if (roam.wall || roam.inAir) return;
  roam.inAir = true;
  roam.glide = false; // 小跳是真跳，别把滑翔的降速封顶带进来
  roam.lift = 0;
  roam.liftV = HOP_SPEED;
}

// 自己扑墙/扑顶：70% 看准最近的一侧屏幕边扑过去，30% 原地火箭跳蹿上天花板。
// thrown = true 复用抛体的「撞墙即吸」—— 扑得再猛也是稳稳贴上，不会弹回来。
// 水平初速按「到边距离 ÷ 空中滑行距离系数」反推，保证落地前一定够到边；
// 扑顶的起跳初速按屏高反推再留 15% 余量，保证顶到天花板；万一差一口气就正常落地，不穿帮
function leap(roam, pos, bounds, now) {
  const spanY = bounds.maxY - bounds.minY;
  if (spanY > 0 && roam.rng() < 0.3) {
    // 扑顶：蹬地蹿上天花板，水平稍微歪一点，不像火箭发射
    roam.dir = roam.rng() < 0.5 ? -1 : 1;
    roam.facing = roam.dir;
    roam.inAir = true;
    roam.glide = true;
    roam.lift = 0;
    roam.liftV = clamp(Math.sqrt(2 * GRAVITY * spanY * 1.15), 0, 3200);
    roam.vx = roam.dir * rand(60, 140, roam.rng);
    roam.thrown = true;
    roam.state = 'leapWall';
    return;
  }
  const side = pos.x - bounds.minX <= bounds.maxX - pos.x ? 'left' : 'right';
  const dist = side === 'left' ? pos.x - bounds.minX : bounds.maxX - pos.x;
  const dir = side === 'left' ? -1 : 1;
  const liftV = rand(LEAP_JUMP[0], LEAP_JUMP[1], roam.rng);
  const airTime = (2 * liftV) / GRAVITY; // 弹道全程（不算滑翔降速封顶）
  const reach = (1 - Math.exp(-WIND_DRAG * airTime)) / WIND_DRAG; // 这段时间水平能滑多远（系数）
  roam.dir = dir;
  roam.facing = dir;
  roam.inAir = true;
  roam.glide = true;
  roam.lift = 0;
  roam.liftV = liftV;
  // ÷0.85：留 15% 余量，保证落地前一两帧就贴到边（贴边瞬间触发撞墙吸附）
  roam.vx = dir * clamp(dist / (reach * 0.85), LEAP_VX_MIN, LEAP_VX_MAX);
  roam.thrown = true;
  roam.state = 'leapWall';
}

// 手动喷火：动作全部停住 —— 龙还在走的话，火的位置会跟着窗口飘。
// 在空中就保留重力快点落地（关掉滑翔），落地前火先喷完
function halt(roam, now, ms) {
  roam.vx = 0;
  roam.state = 'rest';
  roam.stateDuration = ms;
  roam.stateUntil = (now || 0) + ms;
  roam.justEntered = false;
  roam.glide = false;
  roam.wasFlying = false;
  roam.flyX = null;
  roam.flyY = null;
  roam.orbit = null;
  roam.thrown = false;
  roam.slamUntil = 0;
  roam.edgeSince = 0;
}

// 吸上墙：side + 龙身沿墙起点（屏幕坐标，和地面那套 bounds 同一个口径）。
// 墙上一切腾空/飞行状态清零 —— 重力从此归墙管，直到离开墙为止
function stickWall(roam, side, along, now) {
  roam.wall = side;
  roam.wallPos = along;
  roam.wallUntil = now + rand(WALL_STAY[0], WALL_STAY[1], roam.rng);
  roam.wallCooldownUntil = 0;
  roam.inAir = false;
  roam.glide = false;
  roam.lift = 0;
  roam.liftV = 0;
  roam.wasFlying = false;
  roam.flyX = null;
  roam.flyY = null;
  roam.flyVx = 0;
  roam.flyVy = 0;
  roam.orbit = null;
  roam.vx = 0;
  roam.thrown = false;
  roam.slamUntil = 0;
  roam.edgeSince = 0;
  roam.state = 'rest';
  roam.stateDuration = 900;
  roam.stateUntil = now + 900;
  roam.justEntered = false;
  roam.lastLivelyAt = now;
}

// 离墙（只清墙状态；下落的坐标换算和 fall() 由主进程做）
function leaveWall(roam) {
  roam.wall = null;
  roam.wallPos = 0;
  roam.wallUntil = 0;
  roam.vx = 0;
  roam.thrown = false;
  roam.slamUntil = 0;
  roam.edgeSince = 0;
  roam.inAir = false;
  roam.glide = false;
  roam.lift = 0;
  roam.liftV = 0;
  roam.wasFlying = false;
  roam.flyX = null;
  roam.flyY = null;
  roam.orbit = null;
}

// 飞着飞着贴到边上就吸上墙（刚下墙的冷却期不吸）。
// 判据是「贴着边待够 WALL_STICK_DWELL」而不是掷骰子：一掠而过不吸，
// 真贴着边飞就立刻贴上去 —— 原来每帧 2% 的骰子平均要愣 0.8 秒才吸。
// 只有 bounds.canStick（主进程的真实屏幕）才允许 —— 单测的假边界不吸。
// x/y 是当前位置的显式传入（滑翔段没有 flyX/flyY，不传就用飞行坐标，都不能是 null）
function maybeStickFromAir(roam, bounds, now, x, y) {
  if (!bounds.canStick || roam.wall || now < roam.wallCooldownUntil) {
    roam.edgeSince = 0;
    return;
  }
  const px = Number.isFinite(x) ? x : roam.flyX;
  const py = Number.isFinite(y) ? y : roam.flyY;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return;
  const near = [
    ['left', px - bounds.minX],
    ['right', bounds.maxX - px],
    ['top', py - bounds.minY],
  ].filter(([, d]) => d < WALL_AIR_GAP);
  if (!near.length || roam.flyT < 0.35) {
    // 离边远了 / 刚起飞：重新计时
    roam.edgeSince = 0;
    return;
  }
  if (!roam.edgeSince) {
    roam.edgeSince = now;
    return;
  }
  if (now - roam.edgeSince < WALL_STICK_DWELL) return;
  near.sort((a, b) => a[1] - b[1]);
  stickWall(roam, near[0][0], near[0][0] === 'top' ? px : py, now);
}

// 被甩出去：主进程把松手瞬间的手速折算成初速度喂进来（lift0 = 松手时离地高度）。
// 抛体飞行：水平带轻微风阻、竖直吃重力（下落比滑翔快一点），
// 撞到墙/天花板直接吸附（这比概率吸附更「甩得准」），落地恢复站立。
// glide 保持 true：翅膀姿态照常，贴边概率吸附也照常生效
function throwFrom(roam, vx, vy, lift0, now) {
  roam.wall = null;
  roam.wallPos = 0;
  roam.wallUntil = 0;
  roam.orbit = null;
  roam.flyX = null;
  roam.flyY = null;
  roam.flyVx = 0;
  roam.flyVy = 0;
  roam.wasFlying = false;
  roam.state = 'rest';
  roam.stateDuration = 2200;
  roam.stateUntil = now + 2200;
  roam.justEntered = false;
  roam.inAir = true;
  roam.glide = true;
  roam.thrown = true;
  roam.slamUntil = now + SLAM_WINDOW;
  roam.edgeSince = 0;
  roam.lift = Math.max(0, lift0 || 0);
  // 手往上甩（vy < 0）就是往上飞；往下摔也允许，但别太快。
  // 上限按「从屏幕中部一甩能够到天花板」定：1450² / (2·1600) ≈ 657px
  roam.liftV = clamp(-vy, -320, 1450);
  roam.vx = clamp(vx, -1250, 1250);
  if (Math.abs(roam.vx) > 5) {
    roam.dir = roam.vx > 0 ? 1 : -1;
    roam.facing = roam.dir;
  }
  roam.lastLivelyAt = now;
}

// 从高处（比如被拎起来）往地面掉
function fall(roam, height) {
  roam.inAir = true;
  roam.glide = false; // 被松手是真掉，不是自己飞下来
  roam.lift = Math.max(0, height);
  roam.liftV = 0;
  roam.slamUntil = 0; // 慢慢松手不触发撞击吸附
  roam.edgeSince = 0;
}

// 被外部摆放到指定位置（拖拽松手、站成一排、换屏幕）：清掉走动惯性，落地后先站一会儿再继续。
// 垂直状态必须一并清干净 —— 只改 state 的话，正在跳/滑翔的龙会带着 lift 继续在半空飘，
// 表现就是「排完队它们都不在地面上」。需要下落的场景（拖拽松手）会自己再调 fall()。
function reset(roam, now) {
  roam.vx = 0;
  roam.state = 'rest';
  roam.stateDuration = 600;
  roam.stateUntil = (now || 0) + 600;
  roam.justEntered = false;
  roam.inAir = false;
  roam.glide = false;
  roam.lift = 0;
  roam.liftV = 0;
  roam.wasFlying = false;
  roam.flyX = null;
  roam.flyY = null;
  roam.orbit = null;
  roam.wall = null;
  roam.wallPos = 0;
  roam.wallUntil = 0;
  roam.thrown = false;
  roam.slamUntil = 0;
  roam.edgeSince = 0;
}

// 喷火要朝空的那一侧，别对着屏幕边缘把火全喷到框外
function faceOpenSide(roam, pos, bounds) {
  const room = bounds.faceRoom;
  if (!room) return;
  const left = pos.x - bounds.minX;
  const right = bounds.maxX - pos.x;
  if (roam.dir < 0 && left < room && right > left) {
    roam.dir = 1;
    roam.facing = 1;
  } else if (roam.dir > 0 && right < room && left > right) {
    roam.dir = -1;
    roam.facing = -1;
  }
}

// ---------------------------------------------------------------- 飞行
function pickWaypoints(roam, bounds) {
  const spanX = Math.max(0, bounds.maxX - bounds.minX);
  const spanY = Math.max(0, bounds.maxY - bounds.minY);
  const padX = spanX * 0.08;
  const padY = spanY * 0.1;
  const n = 2 + Math.floor(roam.rng() * 3); // 2~4 个航点
  roam.flyWps = [];
  const airFloor = bounds.maxY - spanY * FLY_FLOOR_RATIO; // 巡航最低高度
  for (let i = 0; i < n; i++) {
    // 第一个航点一定在上面：起飞要往上冲，才会像「飞起来」而不是贴地滑
    const upper = i === 0;
    roam.flyWps.push({
      x: rand(bounds.minX + padX, bounds.maxX - padX, roam.rng),
      // 后面几个航点允许往下走（空中下降），但不许降到贴地
      y: upper
        ? rand(bounds.minY + padY, bounds.minY + padY + spanY * 0.3, roam.rng)
        : rand(bounds.minY + padY, Math.max(bounds.minY + padY, airFloor), roam.rng),
    });
  }
  roam.flyI = 0;
}

// ---------------------------------------------------------------- 空中绕圈
// 折线巡航看着像「在赶路」，绕圈才像「自己玩得开心」。
// 圆心落在上半屏、半径按屏幕尺寸收敛，保证整圈都留在可见范围内。
const clampBetween = (v, a, b) => (a > b ? (a + b) / 2 : clamp(v, a, b));

function setupOrbit(roam, bounds) {
  const spanX = Math.max(1, bounds.maxX - bounds.minX);
  const spanY = Math.max(1, bounds.maxY - bounds.minY);
  const rMax = Math.min(spanX * 0.2, spanY * 0.24);
  const rTarget = Math.max(18, rMax * rand(0.6, 1, roam.rng));

  const cx = clampBetween(roam.flyX, bounds.minX + rTarget + 4, bounds.maxX - rTarget - 4);
  const wantCy = bounds.maxY - spanY * (FLY_FLOOR_RATIO + 0.05) - rTarget;
  const cy = clampBetween(
    wantCy,
    bounds.minY + rTarget + 4,
    bounds.maxY - rTarget - spanY * FLY_FLOOR_RATIO
  );

  // 从圆的最低点进圈：那里离地面最近，从地上冲上去刚好接得上，
  // 不会因为「圆心在上面、龙在下面」而一进圈就甩到几百像素外
  const theta = -Math.PI / 2;
  roam.orbit = {
    cx,
    cy,
    r: rTarget,
    rTarget,
    theta,
    // 顺时针/逆时针随机；一圈 2~3 秒
    omega: (roam.rng() < 0.5 ? -1 : 1) * rand(2.0, 3.0, roam.rng),
    // 入场：先沿一条弧冲上去，落到圆周起点，再开始转
    enter: {
      t: 0,
      dur: 0.85,
      fromX: roam.flyX,
      fromY: roam.flyY,
      toX: clamp(cx + Math.cos(theta) * rTarget, bounds.minX, bounds.maxX),
      toY: clamp(cy + Math.sin(theta) * rTarget, bounds.minY, bounds.maxY),
    },
  };
}

function stepOrbit(roam, bounds, dt, out) {
  if (roam.orbit === 'pending') setupOrbit(roam, bounds);
  const o = roam.orbit;
  const px = roam.flyX;
  const py = roam.flyY;

  if (o.enter) {
    // 入场段：从当前位置平滑冲到圆周起点，位置由插值决定
    o.enter.t += dt;
    const k = Math.min(1, o.enter.t / o.enter.dur);
    const e = 1 - Math.pow(1 - k, 3); // 先快后慢，像振翅冲上去
    roam.flyX = clamp(lerp(o.enter.fromX, o.enter.toX, e), bounds.minX, bounds.maxX);
    roam.flyY = clamp(lerp(o.enter.fromY, o.enter.toY, e), bounds.minY, bounds.maxY);
    if (k >= 1) o.enter = null;
  } else {
    o.theta += o.omega * dt;
    o.r += (o.rTarget - o.r) * Math.min(1, dt * 1.2);
    roam.flyX = clamp(o.cx + Math.cos(o.theta) * o.r, bounds.minX, bounds.maxX);
    roam.flyY = clamp(o.cy + Math.sin(o.theta) * o.r, bounds.minY, bounds.maxY);
  }
  // 用位移反推速度，朝向就能跟着切线自动转过来
  roam.flyVx = dt > 0 ? (roam.flyX - px) / dt : 0;
  roam.flyVy = dt > 0 ? (roam.flyY - py) / dt : 0;
  roam.flyT += dt;

  out.x = roam.flyX;
  out.y = roam.flyY;
  if (Math.abs(roam.flyVx) > 24) roam.facing = roam.flyVx > 0 ? 1 : -1;
  out.facing = roam.facing;
  out.walking = false;
  out.running = false;
  out.landed = false;
  out.flying = true;
  out.state = 'fly';
  out.phase = roam.phase;
  out.duration = roam.stateDuration;
  return out;
}

// 一帧的飞行：朝当前航点转向 + 匀速靠近，到点换下一个
function stepFly(roam, bounds, dt, out) {
  if (!Number.isFinite(roam.flyX) || !Number.isFinite(roam.flyY)) {
    // 从地面起飞、或者滑翔途中又振翅接着飞 —— 都得从当前真实高度起步，
    // 不能默认从地面开始，否则会看到它「瞬移回地上再飞上去」
    roam.flyX = out.x;
    roam.flyY = clamp(bounds.maxY - roam.lift, bounds.minY, bounds.maxY);
    roam.inAir = false;
    roam.lift = 0;
    roam.liftV = 0;
    roam.glide = false;
  }
  if (roam.orbit) return stepOrbit(roam, bounds, dt, out);
  if (!roam.flyWps.length || roam.flyI >= roam.flyWps.length) pickWaypoints(roam, bounds);

  const wp = roam.flyWps[roam.flyI] || { x: roam.flyX, y: roam.flyY };
  const dx = wp.x - roam.flyX;
  const dy = wp.y - roam.flyY;
  const dist = Math.hypot(dx, dy);

  if (dist < FLY_WP_REACH) {
    roam.flyI += 1;
    if (roam.flyI >= roam.flyWps.length) pickWaypoints(roam, bounds);
  } else {
    const k = Math.min(1, dt * 2.8); // 转向不能太生硬，不然像瞬移
    roam.flyVx += ((dx / dist) * roam.flySpeed - roam.flyVx) * k;
    roam.flyVy += ((dy / dist) * roam.flySpeed - roam.flyVy) * k;
  }

  roam.flyX = clamp(roam.flyX + roam.flyVx * dt, bounds.minX, bounds.maxX);
  roam.flyY = clamp(roam.flyY + roam.flyVy * dt, bounds.minY, bounds.maxY);

  // 撞到屏幕边缘：速度反向，不然会贴着墙一直顶
  if (roam.flyX <= bounds.minX || roam.flyX >= bounds.maxX) {
    roam.flyVx = -roam.flyVx * 0.5;
    if (roam.flyWps.length) pickWaypoints(roam, bounds);
  }
  if (roam.flyY <= bounds.minY || roam.flyY >= bounds.maxY) roam.flyVy = -roam.flyVy * 0.5;

  roam.flyT += dt;
  const bob = Math.sin(roam.flyT * 2.4) * 5; // 翅膀带起来的上下浮动

  out.x = clamp(roam.flyX, bounds.minX, bounds.maxX);
  out.y = clamp(roam.flyY + bob, bounds.minY, bounds.maxY);
  if (Math.abs(roam.flyVx) > 28) roam.facing = roam.flyVx > 0 ? 1 : -1;
  out.facing = roam.facing;
  out.walking = false;
  out.running = false;
  out.landed = false;
  out.flying = true;
  out.state = 'fly';
  out.phase = roam.phase;
  out.duration = roam.stateDuration;
  return out;
}

// ---------------------------------------------------------------- 爬墙
// 墙上的动作表：没有 fly/hop/sleep —— 前两个会腾空；breathe 可以（火沿墙喷，主进程撑窗）
function nextStateWall(roam, now) {
  if (now >= roam.phaseUntil) {
    roam.phase = roam.phase === 'active' ? 'quiet' : 'active';
    const cfg = PHASES[roam.phase];
    roam.phaseUntil = now + rand(cfg.min, cfg.max, roam.rng);
  }
  let key = pickWeighted(WALL_WEIGHTS[roam.phase], roam.rng);
  if (roam.state === key && (key === 'dash' || key === 'breathe')) key = 'look';
  if (roam.state === key && key.indexOf('stretch') === 0) key = 'look';
  // 歇太久也起来动两下
  if (!LIVELY[key] && now - roam.lastLivelyAt > STILL_QUIET_LIMIT) key = 'walk';
  enterState(roam, now, key);
}

function stepWall(roam, bounds, dt, now, active, out) {
  const w = bounds.wall;
  if (active && now >= roam.stateUntil) nextStateWall(roam, now);

  const moving = active && (roam.state === 'walk' || roam.state === 'dash');
  if (moving) {
    const k = Math.min(1, dt * (roam.state === 'dash' ? 7.5 : 3.5));
    roam.vx += (roam.dir * roam.speed - roam.vx) * k;
  } else {
    roam.vx *= Math.max(0, 1 - dt * 8);
  }

  roam.wallPos = clamp(roam.wallPos + roam.vx * dt, w.min, w.max);
  if (roam.wallPos <= w.min) {
    roam.wallPos = w.min;
    roam.dir = 1;
    roam.vx = Math.abs(roam.vx) * 0.4;
  } else if (roam.wallPos >= w.max) {
    roam.wallPos = w.max;
    roam.dir = -1;
    roam.vx = -Math.abs(roam.vx) * 0.4;
  }

  if (Math.abs(roam.vx) > 5) roam.facing = roam.vx > 0 ? 1 : -1;
  if (w.side === 'top') {
    out.x = roam.wallPos;
    out.y = w.at;
  } else {
    out.x = w.at;
    out.y = roam.wallPos;
  }
  out.facing = roam.facing;
  out.walking = moving && Math.abs(roam.vx) > 4;
  out.running = active && roam.state === 'dash' && Math.abs(roam.vx) > 45;
  out.state = roam.state;
  out.phase = roam.phase;
  out.duration = roam.stateDuration;
  return out;
}

function step(roam, pos, bounds, dt, now, active) {
  const out = {
    x: pos.x,
    y: clamp(bounds.maxY - roam.lift, bounds.minY, bounds.maxY),
    facing: roam.facing,
    walking: false,
    running: false,
    landed: false,
    flying: false,
    state: roam.state,
    phase: roam.phase,
    duration: roam.stateDuration,
  };

  // ---------------------------------------------------- 爬墙：独立小世界，没有重力
  if (roam.wall) {
    if (!bounds.wall) {
      roam.wall = null; // 主进程没给墙信息（换屏等异常）：当掉下墙处理
    } else {
      return stepWall(roam, bounds, dt, now, active, out);
    }
  }

  // 抛体飞行中不自选动作（stateUntil 每帧续期），落地才交还控制权；
  // phaseUntil === 0（刚 createRoam 就被甩）也要等落地再初始化相位，不然第一帧就被 walk 覆盖
  if (roam.thrown && roam.inAir) {
    roam.stateUntil = Math.max(roam.stateUntil, now + 300);
  } else {
    if (roam.phaseUntil === 0) nextState(roam, now);
    if (active && now >= roam.stateUntil) nextState(roam, now);
  }

  if (roam.justEntered) {
    if (roam.state === 'breathe') faceOpenSide(roam, pos, bounds);
    roam.justEntered = false;
  }

  // 被叫停时还在天上 → 不再巡航，直接滑下来
  if (!active && roam.state === 'fly') {
    roam.state = 'rest';
    roam.stateDuration = 800;
    roam.stateUntil = now + 800;
  }

  // 离开飞行状态：把当前高度交给重力，并保留一点前冲惯性。
  // glide = true → 接下来是「张开翅膀往下飞」，不是自由落体。
  if (roam.wasFlying && roam.state !== 'fly') {
    roam.inAir = true;
    roam.glide = true;
    roam.lift = Math.max(0, bounds.maxY - (Number.isFinite(roam.flyY) ? roam.flyY : bounds.maxY));
    roam.liftV = 0;
    roam.vx = roam.flyVx * 0.75;
    roam.flyVx = 0;
    roam.flyVy = 0;
    roam.flyX = null;
    roam.flyY = null;
    roam.orbit = null;
  }
  roam.wasFlying = roam.state === 'fly';

  if (roam.state === 'fly') {
    stepFly(roam, bounds, dt, out);
    maybeStickFromAir(roam, bounds, now, roam.flyX, roam.flyY);
    if (roam.wall) {
      out.state = 'rest';
      out.flying = false;
    }
    return out;
  }

  // ---------------------------------------------- 水平
  const moving = active && (roam.state === 'walk' || roam.state === 'dash');
  // 甩出去的「撞击窗口」还没过：这段时间碰到墙/天花板都立刻吸（落地也算）
  const slamming = roam.slamUntil > now;
  if (roam.thrown && roam.inAir) {
    // 抛体：空中只有轻微风阻，惯性要能带着龙甩出去大半个屏幕
    roam.vx *= Math.max(0, 1 - dt * WIND_DRAG);
  } else if (slamming && !roam.inAir) {
    // 甩完已经落地：不是当场刹死，而是贴地滑过去（撞上墙就吸）。
    // 这一步必须排在 moving 前面 —— 落地后状态机会立刻给个 walk，
    // 走路分支会把速度往回拉到 30px/s，那股甩出去的劲当场就没了（表现就是「愣一下」）。
    roam.vx *= Math.max(0, 1 - dt * 0.45);
  } else if (moving) {
    const k = Math.min(1, dt * (roam.state === 'dash' ? 7.5 : 3.5));
    roam.vx += (roam.dir * roam.speed - roam.vx) * k;
  } else if (roam.inAir && roam.glide) {
    // 滑翔时别急刹：保持一点前进的风，像在滑而不是垂直掉
    roam.vx *= Math.max(0, 1 - dt * 1.1);
  } else {
    roam.vx *= Math.max(0, 1 - dt * 8);
  }

  if (active && roam.state === 'hop' && !roam.inAir) hop(roam);

  // 扑墙起跳（进入状态的同帧蹬地；假边界/冷却期改回走路，不白扑）
  if (active && roam.state === 'leapWall' && !roam.inAir) {
    if (bounds.canStick && now >= roam.wallCooldownUntil) leap(roam, pos, bounds, now);
    else enterState(roam, now, 'walk');
  }

  let x = pos.x + roam.vx * dt;
  // 甩出去撞墙：不用概率，撞上就吸（左右墙）。必须放在弹回逻辑之前 ——
  // 先弹回的话速度已经被反转，这里再用 vx 方向判断就永远吸不上了（表现为「碰到边框会弹」）。
  // 判据用 slamUntil 而不是 thrown：平着甩 lift0 = 0，第一帧就"落地"、thrown 被清掉，
  // 只用 thrown 的话横向甩出去的龙永远走不到这里（撞到边先弹一下，再自己扑墙才吸）。
  if ((roam.thrown || slamming) && !roam.wall && bounds.canStick) {
    if (x <= bounds.minX && roam.vx < -60) {
      x = bounds.minX;
      stickWall(roam, 'left', clamp(bounds.maxY - roam.lift, bounds.minY, bounds.maxY), now);
    } else if (x >= bounds.maxX && roam.vx > 60) {
      x = bounds.maxX;
      stickWall(roam, 'right', clamp(bounds.maxY - roam.lift, bounds.minY, bounds.maxY), now);
    }
  }
  if (x <= bounds.minX) {
    x = bounds.minX;
    roam.dir = 1;
    roam.vx = Math.abs(roam.vx) * 0.4;
  } else if (x >= bounds.maxX) {
    x = bounds.maxX;
    roam.dir = -1;
    roam.vx = -Math.abs(roam.vx) * 0.4;
  }
  out.x = clamp(x, bounds.minX, bounds.maxX);

  // ---------------------------------------------- 垂直：跳跃、坠落、飞行后滑翔落地
  if (roam.inAir) {
    roam.lift += roam.liftV * dt;
    roam.liftV -= GRAVITY * dt;
    // 滑翔：重力照算，但下降速度封顶 —— 它是自己往下飞，不是被摔下来。
    // 甩出去的抛体可以掉得更快些，不然横向甩出去像在飘
    const fallCap = roam.thrown ? GLIDE_SPEED * 1.8 : GLIDE_SPEED;
    if (roam.glide && roam.liftV < -fallCap) roam.liftV = -fallCap;
    if (roam.lift <= 0) {
      roam.lift = 0;
      roam.liftV = 0;
      roam.inAir = false;
      roam.glide = false;
      out.landed = true;
      if (roam.thrown) {
        // 摔完了：恢复站立，别躺在抛体状态里
        roam.thrown = false;
        roam.state = 'rest';
        roam.stateDuration = 700;
        roam.stateUntil = now + 700;
      }
    }
  }
  out.y = clamp(bounds.maxY - roam.lift, bounds.minY, bounds.maxY);

  // 甩出去撞天花板：吸顶（左右墙在上面水平段已经判过，撞上即吸、不会弹）
  if ((roam.thrown || slamming) && !roam.wall && bounds.canStick && roam.liftV > 60 && out.y <= bounds.minY + 1) {
    stickWall(roam, 'top', out.x, now);
  }

  if (Math.abs(roam.vx) > 5) roam.facing = roam.vx > 0 ? 1 : -1;
  out.facing = roam.facing;
  out.walking = moving && Math.abs(roam.vx) > 4;
  // 撞击窗口内已经落地的滑行：腿别僵着，看着还是「被甩出去的那股劲」
  if (slamming && !roam.inAir && Math.abs(roam.vx) > 80) out.walking = true;
  out.running = active && roam.state === 'dash' && Math.abs(roam.vx) > 45;
  out.state = roam.state;
  out.phase = roam.phase;
  out.duration = roam.stateDuration;
  // 还在空中滑翔就继续报「飞」：翅膀姿态、腾空律动都得留着，
  // 否则半空中突然变成走路/睡觉的样子，看着就是掉下来了
  if (roam.inAir && roam.glide && roam.lift > 4) {
    out.state = 'fly';
    out.walking = false;
    out.running = false;
  }
  // 滑翔段也允许贴边吸墙（显式传当前位置 —— 滑翔段 flyX/flyY 已经清空）
  if (roam.inAir && roam.glide) maybeStickFromAir(roam, bounds, now, out.x, out.y);
  if (roam.wall) {
    out.state = 'rest';
    out.flying = false;
    out.walking = false;
    out.running = false;
  }
  return out;
}

// 手动让它睡觉：锁死在睡眠状态，直到 wake 叫醒
function sleepNow(roam, now) {
  roam.state = 'sleep';
  roam.stateDuration = 1e9;
  roam.stateUntil = now + 1e9;
  roam.phaseUntil = now + 1e9;
  roam.vx = 0;
  roam.justEntered = false;
  roam.wasFlying = false;
  roam.inAir = false;
  roam.glide = false;
  roam.lift = 0;
  roam.liftV = 0;
  roam.flyX = null;
  roam.flyY = null;
  roam.orbit = null;
  roam.thrown = false;
}

function wake(roam, now) {
  roam.state = 'rest';
  roam.stateDuration = 700;
  roam.stateUntil = now + 700;
  roam.phaseUntil = now + 700;
  roam.vx = 0;
  roam.justEntered = false;
  roam.inAir = false;
  roam.glide = false;
  roam.lift = 0;
  roam.liftV = 0;
  roam.wasFlying = false;
  roam.flyX = null;
  roam.flyY = null;
  roam.orbit = null;
  roam.thrown = false;
  roam.lastLivelyAt = now;
}

module.exports = {
  createRoam,
  step,
  hop,
  halt,
  fall,
  throwFrom,
  reset,
  sleepNow,
  wake,
  stickWall,
  leaveWall,
  nextState,
  enterState,
  PHASES,
  STATES,
  STRETCH,
  LIVELY,
  STILL_QUIET_LIMIT,
  FLY_SPEED,
  clamp,
};
