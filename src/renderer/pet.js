'use strict';

/* ============================================================
   Long Dragon Desktop Pet — 渲染层
   一张静态图 + 逐列软体变形 = 会走、会冲、会蹲、会喷火的龙
   窗口整体由主进程搬运；渲染层只负责「在窗口里怎么摆」
   ============================================================ */

const canvas = document.getElementById('pet');
const ctx = canvas.getContext('2d', { alpha: true });

// ------------------------------------------------------------ 常量
const SRC_RATIO = 428 / 1120;
const BOTTOM_PADDING = 8; // 与主进程一致：龙脚离窗口底边的距离
const STRIPE = 2; // 逐列变形时的列宽（CSS px）
const WAVE_COUNT = 2.15; // 身上同时存在的波数量

// 每个动作对应一套身体律动：走得快、睡几乎不动、冲刺最疯、飞起来最松
const WAVE_BY_STATE = {
  walk: { speed: 2.8, amp: 1.0 },
  dash: { speed: 5.6, amp: 1.3 },
  fly: { speed: 2.3, amp: 1.25 },
  breathe: { speed: 2.0, amp: 0.8 },
  look: { speed: 1.4, amp: 0.55 },
  hop: { speed: 2.2, amp: 0.8 },
  crouch: { speed: 0.9, amp: 0.4 },
  rest: { speed: 1.0, amp: 0.42 },
  sleep: { speed: 0.62, amp: 0.3 },
  stretchHead: { speed: 1.1, amp: 0.5 },
  stretchBody: { speed: 1.1, amp: 0.45 },
  stretchTail: { speed: 1.3, amp: 0.6 },
};

// ------------------------------------------------------------ 伸展动作
// 一个完整的「抬起来 → 砸下去 → 弹回来」周期（秒）。抬得慢、砸得快，才有重量感。
const SLAM_CYCLE = 0.66;
// 抬/砸的幅度：按龙宽给，大龙动作也大。
// 各部位再乘一个系数 —— 脖子扬起要够夸张才看得出在「伸展」，身子只拱一点就够。
const SLAM_AMP_RATIO = 0.058;
const SLAM_AMP_BY_PART = { head: 1.3, body: 1.0, tail: 1.15 };

// 动作状态 → 动哪一段
const STRETCH_PART = {
  stretchHead: 'head',
  stretchBody: 'body',
  stretchTail: 'tail',
};

// 各部位在素材横向上的影响权重。原图头在最左（嘴在 2.3%），尾巴拖到最右。
const SLAM_REGION = {
  // 头：最左端满权重，往脖子方向衰减 —— 整段脖子跟着扬起来
  head: (u) => Math.pow(1 - clamp((u - 0.03) / 0.42, 0, 1), 1.35),
  // 身子：中段鼓起，两端归零，像背拱起来再砸下去
  body: (u) => Math.pow(Math.sin(Math.PI * clamp((u - 0.16) / 0.62, 0, 1)), 1.15),
  // 尾巴：越靠尾尖摆得越狠
  tail: (u) => Math.pow(clamp((u - 0.5) / 0.48, 0, 1), 1.5),
};

// 嘴在素材里的位置：横向 13%、纵向 50%（对齐那张带牙的嘴缝）
// 嘴 = 原图最左边那个半圆（张开的嘴）：中心在 1120x428 原图的 (26,230)
const MOUTH_U = 0.023;
const MOUTH_V = 0.537;

const WALL_PAD_FOOT = 8; // 与主进程一致：墙上窗口里，脚底离贴墙那边的距离

// ------------------------------------------------------------ 运行状态
let DPR = 1;
let CSS_W = 0;
let CSS_H = 0;
let clock = 0; // 秒，渲染用的时间轴

let dragonImg = null;
let dragonCanvas = null;
let hitMask = null;
let MASK_W = 0;
let MASK_H = 0;

const st = {
  W: 320,
  H: 122,
  facing: -1, // -1 头朝左（原图方向）；1 头朝右（镜像）
  facingTarget: -1,
  state: 'walk', // 由主进程下发：walk / dash / breathe / crouch / look / hop / rest / sleep
  squash: 0, // 落地、被戳时的弹性脉冲
  dragging: false,
  roaming: true,
  lastIgnore: null,
  wallShift: 0, // 墙上喷火撑窗的锚点补偿（相对窗口中心，主进程下发）
  // 伸展动作：当前动哪一段、起拍时刻、权重（0 平滑进到 1，切走再落回 0）
  stretchPart: null,
  stretchT0: 0,
  stretchW: 0,
  wall: null, // null = 地面 / 'left' | 'right' | 'top' = 吸在墙上（整条龙旋转着画）
  manual: false, // 开发截图时由 __devStep 接管时间轴
  mode: '2d', // '2d' = 逐列变形画布 / '3d' = 三维模型（见 3d/pet3d.js）
  stateDur: 0, // 主进程下发的当前动作时长（ms），转交给 3D 层
};

// ------------------------------------------------------------ 3D 模式桥
// pet3d.js 是延迟加载的 ES module：它加载完成前先把调用排队，就绪后再按序回放
const bridge3d = {
  queue: [],
  send(name, ...args) {
    const p = window.Pet3D;
    if (p && typeof p[name] === 'function') return p[name](...args);
    if (name !== 'hitTest') this.queue.push([name, args]);
    return undefined;
  },
  flush() {
    const p = window.Pet3D;
    if (!p) return;
    const q = this.queue;
    this.queue = [];
    for (const [name, args] of q) {
      if (typeof p[name] === 'function') p[name](...args);
    }
  },
};
window.addEventListener('pet3d-ready', () => bridge3d.flush());

function snap3d() {
  return {
    mode: st.mode,
    W: st.W,
    facing: st.facingTarget,
    state: st.dragging ? 'walk' : st.state,
    duration: st.stateDur || 0,
    wall: st.wall,
    wallShift: st.wallShift,
    dragging: st.dragging,
  };
}

function push3d() {
  bridge3d.send('sync', snap3d());
}

function setMode(mode) {
  const m = mode === '3d' ? '3d' : '2d';
  if (m === st.mode) return;
  st.mode = m;
  if (m === '3d') {
    breathLeft = 0; // 2D 火焰账不跨模式延续
    // 3D 模型懒加载：第一帧画出来之前继续显示 2D，避免中间空一下
    const p = window.Pet3D;
    if (p && typeof p.probe === 'function' && p.probe().running) canvas.style.display = 'none';
  } else {
    canvas.style.display = 'block';
  }
}
// 3D 第一帧就绪：这时才把 2D 画布收起来
window.addEventListener('pet3d-started', () => {
  if (st.mode === '3d') canvas.style.display = 'none';
});

// 姿态权重，全部平滑过渡：0=无 1=完全进入该姿态
const pose = { crouch: 0, dash: 0, breathe: 0 };

const flames = [];

// 喷火节奏：由主进程下发的动作时长决定，喷完就停
let breathLeft = 0;
let breathTotal = 0;
let breathAcc = 0;

// 火焰随体型缩放：以 S（320px）为基准，大小龙的火一样「凶」。
// 下限 0.45：很小（sleepy 压缩后）的火苗也别细成一根线
const fireK = () => clamp(st.W / 320, 0.45, 2.2);

// 火焰射程的「满额」：实测看得见的那段火约 0.65W，按 0.7W 收
const FIRE_REACH_RATIO = 0.7;
// 火允许飞到离边界多少像素就收干净（别贴着像素边停）
const FIRE_EDGE_KEEP = 4;
// 主进程下发：喷火时窗口在屏幕上的位置 + 工作区（屏幕外的像素画不出来，得自己算余量）
let fireFrame = null;
// 截图/测试用的假余量（px），设了就不看 fireFrame
let roomOverride = null;
// 这一口火最多能飞多远（本地 px）。不是估的，是射线打到边界算出来的
let fireLimit = Infinity;
// 由 fireLimit 推出的射程缩放（0.12~1）
let fireFit = 1;

// ------------------------------------------------------------ 工具
const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rand = (a, b) => a + Math.random() * (b - a);
const approach = (cur, target, rate, dt) => lerp(cur, target, clamp(dt * rate, 0, 1));

// 伸展在某时刻的基础幅度（不含部位区域权重）。paintBody 和嘴/点击检测共用，
// 不然头抬起来了、火还从原来的位置喷 —— 手动喷火就会打在脖子/下巴上
function slamAmpAt(t) {
  if (!(st.stretchW > 0.01) || !st.stretchPart) return 0;
  const p = (((t - st.stretchT0) / SLAM_CYCLE) % 1 + 1) % 1;
  const k = SLAM_AMP_BY_PART[st.stretchPart] || 1;
  return slamCurve(p) * st.W * SLAM_AMP_RATIO * k * st.stretchW;
}

// 第 u 列在 t 时刻的伸展垂直位移（负 = 抬起）
function stretchOffsetAt(u, t) {
  const region = st.stretchPart && SLAM_REGION[st.stretchPart];
  if (!region) return 0;
  return slamAmpAt(t) * region(clamp(u, 0, 1));
}

// 「抬 — 砸 — 回弹」曲线，p ∈ [0,1) 为一个周期。
// 返回负数 = 往上抬，正数 = 往下砸。抬到 -1，砸到 +0.42，然后弹回 0。
function slamCurve(p) {
  if (p < 0.52) return -Math.sin((p / 0.52) * Math.PI * 0.5); // 缓出地抬起来
  if (p < 0.74) {
    const k = (p - 0.52) / 0.22;
    return -1 + 1.42 * k * k; // 加速下坠，落点 +0.42
  }
  const k = (p - 0.74) / 0.26;
  return 0.42 * (1 - k) * (1 - k); // 反弹回位
}


// ------------------------------------------------------------ 尺寸
function resizeCanvas() {
  DPR = window.devicePixelRatio || 1;
  CSS_W = window.innerWidth;
  CSS_H = window.innerHeight;
  canvas.width = Math.round(CSS_W * DPR);
  canvas.height = Math.round(CSS_H * DPR);
  canvas.style.width = CSS_W + 'px';
  canvas.style.height = CSS_H + 'px';
  if (window.Pet3D) bridge3d.send('resize');
}

// ------------------------------------------------------------ 素材
function rebuildDragon() {
  const W = st.W;
  const H = Math.round(W * SRC_RATIO);
  st.H = H;
  // 离屏画布的上下留白：要同时装得下走路的波浪和伸展时最大幅度的抬起
  BODY_PAD = Math.ceil(14 + W * 0.085);

  const off = document.createElement('canvas');
  off.width = Math.round(W * DPR);
  off.height = Math.round(H * DPR);
  const g = off.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(dragonImg, 0, 0, off.width, off.height);
  dragonCanvas = off;
}

function buildHitMask() {
  MASK_W = 300;
  MASK_H = Math.round(MASK_W * SRC_RATIO);
  const c = document.createElement('canvas');
  c.width = MASK_W;
  c.height = MASK_H;
  const g = c.getContext('2d');
  g.drawImage(dragonImg, 0, 0, MASK_W, MASK_H);
  const data = g.getImageData(0, 0, MASK_W, MASK_H).data;
  hitMask = new Uint8Array(MASK_W * MASK_H);
  for (let i = 0; i < hitMask.length; i++) hitMask[i] = data[i * 4 + 3];
}

// ------------------------------------------------------------ 几何
// 龙脚钉在窗口底边。窗口本身由主进程搬（连跳跃都是整窗上移），
// 所以这里没有任何垂直浮动 —— 它站在地上，不会自己飘。
function bodyBaseY() {
  return CSS_H - BOTTOM_PADDING;
}

function scaleSign() {
  const s = -st.facing;
  return Math.abs(s) < 0.22 ? (s >= 0 ? 0.22 : -0.22) : s;
}

function forwardDir() {
  return st.facing >= 0 ? 1 : -1;
}

function hitTest(px, py) {
  if (st.mode === '3d') {
    const p = window.Pet3D;
    return !!(p && typeof p.hitTest === 'function' && p.hitTest(px, py));
  }
  if (!hitMask) return false;
  const W = st.W;
  const H = st.H;
  const a = viewAnchor();
  const { sx, sy, shift } = bodyTransform();

  // 屏幕点 → 本地点（爬墙时先转回去）
  let dx = px - a.x;
  let dy = py - a.y;
  if (a.rot) {
    const c = Math.cos(a.rot);
    const s = Math.sin(a.rot);
    const rx = dx * c + dy * s;
    const ry = -dx * s + dy * c;
    dx = rx;
    dy = ry;
  }

  const lx = W / 2 + (dx - shift) / sx;
  // 抬起来的头：屏幕点先换回「没抬时的本地 y」，再查命中掩码
  const ly = H + dy / sy - stretchOffsetAt(lx / W, clock);
  if (lx < -8 || lx > W + 8 || ly < -8 || ly > H + 8) return false;

  const mx = clamp(Math.floor((lx / W) * MASK_W), 0, MASK_W - 1);
  const my = clamp(Math.floor((ly / H) * MASK_H), 0, MASK_H - 1);

  // 3x3 采样，容忍波浪造成的几像素偏移
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const sx = clamp(mx + dx, 0, MASK_W - 1);
      const sy = clamp(my + dy, 0, MASK_H - 1);
      if (hitMask[sy * MASK_W + sx] > 60) return true;
    }
  }
  return false;
}

// 视图锚点：脚底中心在窗口里的位置 + 整条龙的旋转角。
// 爬墙时把本地坐标系整体转过去：左墙顺时针 90°（脚朝左）、右墙逆时针（脚朝右）、顶上倒挂
function viewAnchor() {
  const sh = st.wallShift || 0;
  if (st.wall === 'left') return { x: WALL_PAD_FOOT, y: CSS_H / 2 + sh, rot: Math.PI / 2 };
  if (st.wall === 'right') return { x: CSS_W - WALL_PAD_FOOT, y: CSS_H / 2 + sh, rot: -Math.PI / 2 };
  if (st.wall === 'top') return { x: CSS_W / 2 + sh, y: WALL_PAD_FOOT, rot: Math.PI };
  return { x: CSS_W / 2, y: CSS_H - BOTTOM_PADDING, rot: 0 };
}

// 嘴的位置：跟着身体的缩放/位移一起走，喷火才不会飘到额头上去
// （之前用的固定坐标忽略了身体变换，火苗就跑到头顶了）
// 返回「本地坐标」（脚底中心为原点）—— 爬墙时整个画面已经被旋转，火跟着坐标走
function mouthWorld() {
  const { sx, sy, shift } = bodyTransform();
  return {
    x: shift + sx * (st.W * MOUTH_U - st.W / 2),
    // 伸展把头抬起来时，嘴也跟着抬 —— 火必须从抬起来的嘴里出来
    y: sy * (st.H * MOUTH_V - st.H + stretchOffsetAt(MOUTH_U, clock)),
  };
}

// ------------------------------------------------------------ 火的可用空间
// 从 (px,py) 沿单位方向 (dx,dy) 打到矩形外面要飞多远。起点假设在矩形里。
function rayToBox(px, py, dx, dy, x0, y0, x1, y1) {
  let t = Infinity;
  if (dx > 1e-6) t = Math.min(t, (x1 - px) / dx);
  else if (dx < -1e-6) t = Math.min(t, (x0 - px) / dx);
  if (dy > 1e-6) t = Math.min(t, (y1 - py) / dy);
  else if (dy < -1e-6) t = Math.min(t, (y0 - py) / dy);
  return Math.max(0, t);
}

// 这一口火能飞多远：从嘴沿喷火方向，量到「画布边界」和「屏幕可用区边界」里更近的那个。
// 画布 = 窗口，窗口的透明边可以伸出屏幕，但屏幕外的像素不会被画出来 —— 所以两个都要量。
// 爬墙时整个坐标系被旋转了，方向也要跟着转，不能只看水平。
function rayDistance() {
  if (roomOverride !== null) return roomOverride;
  if (!fireFrame) return Infinity;

  const a = viewAnchor();
  const m = mouthWorld();
  const rot = a.rot || 0;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  // 嘴在画布里的位置（画布坐标 = 窗口内容坐标）
  const ox = a.x + m.x * c - m.y * s;
  const oy = a.y + m.x * s + m.y * c;
  // 喷火方向：本地 ±x，转到画布方向
  const dir = forwardDir();
  const dx = dir * c;
  const dy = dir * s;

  const tCanvas = rayToBox(ox, oy, dx, dy, 0, 0, CSS_W, CSS_H);
  const tScreen = rayToBox(
    ox,
    oy,
    dx,
    dy,
    fireFrame.ax - fireFrame.x,
    fireFrame.ay - fireFrame.y,
    fireFrame.ax - fireFrame.x + fireFrame.aw,
    fireFrame.ay - fireFrame.y + fireFrame.ah
  );
  return Math.min(tCanvas, tScreen);
}

// ------------------------------------------------------------ 穿透控制
function setIgnore(shouldIgnore) {
  if (st.lastIgnore === shouldIgnore) return;
  st.lastIgnore = shouldIgnore;
  window.petAPI.setIgnoreMouse(shouldIgnore);
}

// ------------------------------------------------------------ 火焰粒子
function spawnPuff() {
  const m = mouthWorld();
  const dir = forwardDir();
  const k = fireK();
  for (let i = 0; i < Math.max(6, Math.round(14 * k)); i++) {
    const spread = rand(-0.42, 0.42);
    const speed = rand(130, 250) * k * fireFit;
    flames.push({
      x: m.x + dir * rand(0, 5) * k,
      y: m.y + rand(-3, 3) * k,
      vx: dir * speed * Math.cos(spread),
      vy: speed * Math.sin(spread) * 0.7 - rand(0, 25) * k,
      life: 0,
      max: rand(0.3, 0.5),
      r: rand(4, 9) * k,
      jet: false,
    });
  }
}

// 喷火：一口连续的大火柱。粒子数量、初速、体量都比戳一下的火大一圈
function spawnJet() {
  const m = mouthWorld();
  const dir = forwardDir();
  const k = 0.55 + 0.45 * Math.random();
  const fk = fireK();
  const spread = rand(-0.22, 0.22) * k;
  const speed = rand(340, 760) * k * fk * fireFit;
  flames.push({
    x: m.x + dir * rand(1, 12) * fk,
    y: m.y + rand(-2.5, 2.5) * fk,
    vx: dir * speed * Math.cos(spread),
    vy: speed * Math.sin(spread) * 0.5 - rand(8, 40) * fk,
    life: 0,
    max: rand(0.34, 0.68),
    // 粒子小而密 → 连成一条火舌；大而稀就会散成一串珠子
    r: rand(5, 9.5) * (0.85 + 0.3 * k) * fk,
    jet: true,
  });
}

function startBreath(seconds) {
  breathTotal = clamp(seconds || 1.1, 0.4, 2.4);
  breathLeft = breathTotal;
  breathAcc = 0;
}

function updateFlames(dt) {
  // 贴屏幕边时把火收短 —— 屏幕上画不出来的部分不存在，
  // 不收短的话就是被屏幕边界一刀切，龙越大被切掉的越多。
  // 火一点都不能被裁：先算出这一口能飞多远，再按它收射程；
  // 边界附近还会逐粒淡出（drawFlames），所以哪怕算差几像素也不会出现硬切线
  const raw = rayDistance();
  fireLimit = raw === Infinity ? Infinity : Math.max(0, raw - FIRE_EDGE_KEEP);
  const wantFit = fireLimit === Infinity ? 1 : clamp(fireLimit / (st.W * FIRE_REACH_RATIO), 0.12, 1);
  // 空中没有火苗时直接到位，别让第一口的几粒火先按满射程飞出去；
  // 火在飞的时候才做平滑，龙边走边喷也不会一跳一跳
  fireFit = flames.length ? approach(fireFit, wantFit, 14, dt) : wantFit;

  // 喷火期间持续吐火，速率跟动作时长挂钩；大龙喷得更多
  if (breathLeft > 0) {
    breathLeft = Math.max(0, breathLeft - dt);
    breathAcc += dt * 420 * fireK();
    while (breathAcc >= 1) {
      spawnJet();
      breathAcc -= 1;
    }
  }

  for (let i = flames.length - 1; i >= 0; i--) {
    const f = flames[i];
    f.life += dt;
    if (f.life >= f.max) {
      flames.splice(i, 1);
      continue;
    }
    f.x += f.vx * dt;
    f.y += f.vy * dt;
    f.vx *= 1 - (f.jet ? 2.2 : 2.2) * dt;
    // 火是热的，往上飘；升力也按体型给，大火苗的弧线才不会被压扁
    f.vy = f.vy * (1 - 1.2 * dt) - (f.jet ? 46 : 55) * dt * fireK();
  }

  // 火全散完了就清掉位置信息，下次喷火等主进程重新发（别拿旧位置的余量算）
  if (breathLeft <= 0 && !flames.length) fireFrame = null;
}

// 主火柱：一条从嘴里冲出去、末端收尖的焰舌。
// 光靠粒子会散成一串珠子，得有一块连续的实体撑住形状。
// 火柱的核心：只有嘴边这一小段，形状硬朗、亮度最高。
// 更远的部分交给粒子（它们会自然扩散、变淡），不用几何图形去假装。
function drawJetCone() {
  const k = pose.breathe;
  if (k < 0.06) return;

  const m = mouthWorld();
  const dir = forwardDir();
  const flick = 0.92 + 0.08 * Math.sin(clock * 29);
  // 火柱也不能顶出能喷的范围
  const len = Math.min(st.W * 0.17 * k * flick * fireFit, Math.max(0, fireLimit));
  // 半宽很窄：嘴口细、中段略鼓、末端收尖，才不会糊成一团白色棉花糖
  const half = st.H * 0.05 * (0.95 + 0.05 * Math.sin(clock * 37));
  const x0 = m.x + dir * 5;
  const x1 = x0 + dir * len;
  const yc = m.y;

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';

  const g = ctx.createLinearGradient(x0, 0, x1, 0);
  g.addColorStop(0, `rgba(255, 246, 198, ${0.6 * k})`);
  g.addColorStop(0.3, `rgba(255, 224, 120, ${0.5 * k})`);
  g.addColorStop(0.7, `rgba(255, 168, 56, ${0.26 * k})`);
  g.addColorStop(1, 'rgba(255, 132, 40, 0)');
  ctx.fillStyle = g;

  ctx.beginPath();
  ctx.moveTo(x0, yc - half * 0.4);
  ctx.quadraticCurveTo(x0 + dir * len * 0.5, yc - half * 1.25, x1, yc);
  ctx.quadraticCurveTo(x0 + dir * len * 0.5, yc + half * 1.25, x0, yc + half * 0.4);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawFlames() {
  if (!flames.length) return;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const m = mouthWorld();
  const dir = forwardDir();
  const capped = fireLimit !== Infinity;
  for (const f of flames) {
    const k = f.life / f.max;
    // 火焰粒子越老越大越淡（扩散、冷却），而不是缩小
    const r = f.r * (f.jet ? 0.8 + 0.9 * k : 1 - k * 0.5);
    let a = (1 - k * 0.8) * (f.jet ? 0.42 : 0.85);
    // 快到边界就淡出去：宁可让火「用尽」，也不让屏幕给它切一刀
    if (capped) {
      const ahead = (f.x - m.x) * dir; // 沿喷火方向飞了多远（本地 px）
      const over = ahead + r - fireLimit;
      if (over > 0) {
        a *= clamp(1 - over / r, 0, 1);
        if (a <= 0.002) continue;
      }
    }
    const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, r);
    if (k < 0.2) {
      g.addColorStop(0, `rgba(255, 240, 176, ${a})`);
      g.addColorStop(0.55, `rgba(255, 214, 108, ${a * 0.8})`);
      g.addColorStop(1, 'rgba(255, 176, 62, 0)');
    } else if (k < 0.58) {
      g.addColorStop(0, `rgba(255, 200, 96, ${a})`);
      g.addColorStop(0.6, `rgba(255, 148, 48, ${a * 0.75})`);
      g.addColorStop(1, 'rgba(255, 112, 34, 0)');
    } else {
      g.addColorStop(0, `rgba(248, 128, 56, ${a * 0.9})`);
      g.addColorStop(1, 'rgba(230, 72, 34, 0)');
    }
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(f.x, f.y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// 嘴口的炽白光团：让火柱「有源头」，不是一堆飘散的球
function drawMouthGlow() {
  const k = pose.breathe;
  if (k < 0.05) return;
  const m = mouthWorld();
  const dir = forwardDir();
  const flicker = 0.82 + 0.18 * Math.sin(clock * 42) + 0.08 * Math.sin(clock * 97);
  // 嘴口的光团也不许顶出可用空间（贴边时它会缩成一小点，而不是被切）
  const r = Math.min(7 * fireK() * k * flicker, Math.max(1.5, fireLimit));

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const g = ctx.createRadialGradient(m.x + dir * 3, m.y, 0, m.x + dir * 3, m.y, r);
  g.addColorStop(0, `rgba(255, 250, 228, ${0.5 * k})`);
  g.addColorStop(0.35, `rgba(255, 234, 156, ${0.3 * k})`);
  g.addColorStop(1, 'rgba(255, 170, 60, 0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(m.x + dir * 3, m.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// ------------------------------------------------------------ 更新
// 当前姿态对身体的整体变换（含被戳时的弹性、喷火时的抖动）
function bodyTransform() {
  const c = pose.crouch;
  const d = pose.dash;
  const b = pose.breathe;
  const squash = 1 + Math.sin(st.squash * Math.PI) * 0.06;
  return {
    sx: scaleSign() * (1 + 0.1 * c + 0.11 * d) * (1 - 0.02 * b),
    sy: squash * (1 - 0.18 * c - 0.05 * d) * (1 + 0.015 * b),
    // 冲刺前倾、喷火后坐，外加一点抖动
    shift: forwardDir() * (9 * d - 4 * b) + b * Math.sin(clock * 46) * 1.1,
  };
}

function poseTargets(state) {
  return {
    crouch: state === 'crouch' ? 1 : state === 'sleep' ? 0.45 : 0,
    dash: state === 'dash' ? 1 : 0,
    breathe: state === 'breathe' ? 1 : 0,
  };
}

function applyState(state, durationMs) {
  if (!state) return;
  // 被拎着的时候只乖乖走路：主进程重发的 config/motion 不许把抓起来前的动作续播出来
  if (st.dragging) state = 'walk';
  st.state = state;
  st.stateDur = durationMs || 0;
  if (state === 'breathe') startBreath((durationMs || 1100) / 1000);
  else breathLeft = Math.min(breathLeft, 0.18); // 火尾自然收掉，不一刀切断
}

function update(dt, t) {
  clock = t;

  // 朝向平滑过渡（转身只做水平镜像，不抬身体）
  st.facing = lerp(st.facing, st.facingTarget, clamp(dt * 11, 0, 1));
  if (Math.abs(st.facing - st.facingTarget) < 0.01) st.facing = st.facingTarget;

  const target = poseTargets(st.state);
  pose.crouch = approach(pose.crouch, target.crouch, 9, dt);
  pose.dash = approach(pose.dash, target.dash, 16, dt);
  pose.breathe = approach(pose.breathe, target.breathe, 11, dt);

  // 伸展：换部位就重新起拍；动作结束后权重滑回 0，位移自然收掉
  const part = STRETCH_PART[st.state] || null;
  if (part && part !== st.stretchPart) {
    st.stretchPart = part;
    st.stretchT0 = t;
  }
  st.stretchW = approach(st.stretchW, part ? 1 : 0, 9, dt);
  if (!part && st.stretchW < 0.02) {
    st.stretchW = 0;
    st.stretchPart = null;
  }

  st.squash = Math.max(0, st.squash - dt * 4);
}

// ------------------------------------------------------------ 渲染
// 身体先按 1:1 设备像素画进离屏画布，再整块贴到主画布上。
// 直接在缩放后的坐标里逐列 drawImage，相邻列的接缝会被抗锯齿成一根根竖线。
let bodyCanvas = null;
let BODY_PAD = 30; // 上下留白，容纳波浪起伏和伸展时抬起来的那一段

function ensureBodyCanvas() {
  const w = Math.ceil(st.W * DPR);
  const h = Math.ceil((st.H + BODY_PAD * 2) * DPR);
  if (!bodyCanvas || bodyCanvas.width !== w || bodyCanvas.height !== h) {
    bodyCanvas = document.createElement('canvas');
    bodyCanvas.width = w;
    bodyCanvas.height = h;
  }
  return bodyCanvas;
}

function paintBody(t, uStart) {
  const cv = ensureBodyCanvas();
  const g = cv.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, cv.width, cv.height);

  const W = st.W;
  const H = st.H;
  const off = dragonCanvas;
  const wave = WAVE_BY_STATE[st.state] || WAVE_BY_STATE.walk;
  const amp = 7.6 * (W / 520) * wave.amp;
  const cols = Math.ceil(W / STRIPE) + 1;
  const first = Math.max(0, Math.floor(((uStart || 0) * W) / STRIPE));

  // 伸展：曲线一帧算一次，每列再乘自己那段的区域权重（与嘴/点击同一套公式）
  const region = st.stretchW > 0.01 && st.stretchPart ? SLAM_REGION[st.stretchPart] : null;
  const slamAmp = slamAmpAt(t);
  st.lastSlam = region
    ? { p: Math.round(((((t - st.stretchT0) / SLAM_CYCLE) % 1 + 1) % 1) * 1000) / 1000, amp: Math.round(slamAmp * 10) / 10, w: st.stretchW }
    : null;

  for (let i = first; i < cols; i++) {
    const dx = i * STRIPE;
    const u = dx / W;
    // 头部稳、越往后摆得越厉害
    const env = Math.pow(clamp(u, 0, 1), 1.55) * 1.15;
    const phase = u * Math.PI * 2 * WAVE_COUNT - t * wave.speed;
    const offY = Math.sin(phase) * amp * env;
    const dragWobble = st.dragging ? Math.sin(t * 9 - u * 3.4) * 4 * env : 0;
    const slamY = stretchOffsetAt(u, t);

    // 源与目标严格 1:1 设备像素，描边不会被横向拉伸糊掉
    g.drawImage(
      off,
      dx * DPR,
      0,
      STRIPE * DPR,
      off.height,
      dx * DPR,
      (BODY_PAD + offY + dragWobble + slamY) * DPR,
      STRIPE * DPR,
      H * DPR
    );
  }
  return cv;
}

// 把画好的身体贴到指定位置（anchor 是脚底中点）
function blitBody(cv, x, y, sx, sy, alpha) {
  ctx.save();
  if (alpha !== undefined) ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  ctx.scale(sx, sy);
  ctx.translate(-st.W / 2, -st.H - BODY_PAD);
  ctx.drawImage(cv, 0, 0, st.W, st.H + BODY_PAD * 2);
  ctx.restore();
}

function render(t) {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, CSS_W, CSS_H);
  if (!dragonCanvas) return;

  // 爬墙：整个本地坐标系转过去，身体/火焰/嘴部光全都跟着转
  const a = viewAnchor();
  ctx.save();
  ctx.translate(a.x, a.y);
  if (a.rot) ctx.rotate(a.rot);

  // 本地坐标：脚底中心 = 原点
  const fwd = forwardDir();
  const { sx, sy, shift } = bodyTransform();
  const d = pose.dash;

  // 冲刺残影：只把后半身往身后错开再贴一遍，脑袋保持干净
  if (d > 0.12) {
    const ghost = paintBody(t - 0.06, 0.46);
    blitBody(ghost, shift - fwd * 20 * d, 0, sx, sy, 0.34 * d);
  }

  const body = paintBody(t, 0);
  blitBody(body, shift, 0, sx, sy);

  drawJetCone();
  drawFlames();
  drawMouthGlow();
  ctx.restore();
}

// ------------------------------------------------------------ 交互
let pointerDown = false;
let dragStarted = false;
let downX = 0;
let downY = 0;
let downTime = 0;

window.addEventListener('mousemove', (e) => {
  if (pointerDown && !dragStarted) {
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) {
      dragStarted = true;
      st.dragging = true;
      // 提起来就走路：别把抓起来前的喷火/冲刺/伸展挂在身上循环
      st.state = 'walk';
      breathLeft = Math.min(breathLeft, 0.18);
      document.body.style.cursor = 'grabbing';
      push3d();
      window.petAPI.dragStart();
    }
  }
  if (dragStarted) return;

  const onDragon = hitTest(e.clientX, e.clientY);
  setIgnore(!onDragon);
  document.body.style.cursor = onDragon ? 'grab' : 'default';
});

window.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  if (!hitTest(e.clientX, e.clientY)) return;
  pointerDown = true;
  dragStarted = false;
  downX = e.clientX;
  downY = e.clientY;
  downTime = performance.now();
  window.petAPI.setIgnoreMouse(false);
});

window.addEventListener('mouseup', () => {
  if (!pointerDown) return;
  const wasDrag = dragStarted;
  pointerDown = false;

  if (wasDrag) {
    dragStarted = false;
    st.dragging = false;
    document.body.style.cursor = 'grab';
    push3d();
    window.petAPI.dragStop();
  } else if (performance.now() - downTime < 600) {
    // 戳一下：抖一下 + 喷口小火（墙上也喷 —— 渲染坐标系整体旋转，火跟着坐标走）
    st.squash = 0.45;
    spawnPuff();
    bridge3d.send('poke');
    window.petAPI.poke();
  }
});

window.addEventListener('blur', () => {
  if (pointerDown && dragStarted) {
    pointerDown = false;
    dragStarted = false;
    st.dragging = false;
    push3d();
    window.petAPI.dragStop();
  }
});

window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  window.petAPI.openContextMenu();
});

window.addEventListener('resize', resizeCanvas);

// 墙上的朝向换算：右墙/顶上把镜像翻一下，头才会指着爬的方向
function motionFacing(f) {
  const flip = st.wall === 'right' || st.wall === 'top' ? -1 : 1;
  return (f >= 0 ? 1 : -1) * flip;
}

// ------------------------------------------------------------ 配置
window.petAPI.onConfig((cfg) => {
  if (cfg.mode) setMode(cfg.mode);
  if (cfg.dragonWidth && cfg.dragonWidth !== st.W) {
    st.W = cfg.dragonWidth;
    rebuildDragon();
  }
  st.roaming = cfg.roaming;
  const wall = cfg.wall || null;
  if (wall !== st.wall) {
    st.wall = wall; // 上墙/下墙不清火：火焰画在旋转后的本地坐标系里，跟着龙走
  }
  st.wallShift = cfg.wallShift || 0;
  if (!cfg.roaming) {
    st.state = 'rest'; // 被叫停就趴着，别保持走路律动
    breathLeft = 0;
  }
  if (typeof cfg.facing === 'number') {
    st.facingTarget = motionFacing(cfg.facing);
  }
  if (cfg.state) applyState(cfg.state, 0);
  push3d();
});

// 主进程每换一个动作/朝向就发一次
window.petAPI.onMotion((m) => {
  if (typeof m.facing === 'number') st.facingTarget = motionFacing(m.facing);
  if (m.state) applyState(m.state, m.duration);
  push3d();
});

// 喷火期间主进程会持续下发「窗口在屏幕上的位置 + 工作区」，
// 渲染层拿它算火焰最多能飞多远 —— 屏幕外的像素画不出来，所以火必须自己收。
window.petAPI.onFireFrame((fr) => {
  if (!fr) return;
  fireFrame = {
    x: Number(fr.x) || 0,
    y: Number(fr.y) || 0,
    ax: Number(fr.ax) || 0,
    ay: Number(fr.ay) || 0,
    aw: Number(fr.aw) || 0,
    ah: Number(fr.ah) || 0,
  };
  bridge3d.send('setFireFrame', fireFrame);
});

// 落地：压一下再弹回
window.petAPI.onLanded(() => {
  st.squash = 1;
  bridge3d.send('landed');
});

window.petAPI.onDragEnd(() => {
  st.dragging = false;
  st.state = 'rest';
  breathLeft = 0;
  push3d();
});

// ------------------------------------------------------------ 启动
function boot() {
  resizeCanvas();
  dragonImg = new Image();
    dragonImg.onload = () => {
    buildHitMask();
    rebuildDragon();
    push3d();
    window.petAPI.ready();

    let last = performance.now();
    function loop(now) {
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const t = now / 1000;
      // manual = 截图工具接管了时间轴，别让真实时间的这一帧把画面覆盖掉
      if (!st.manual) {
        update(dt, t);
        if (st.mode !== '3d') {
          updateFlames(dt);
          render(t);
        }
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  };
  dragonImg.onerror = () => console.error('龙图加载失败');
  dragonImg.src = '../../assets/dragon@2x.png';
}

// 开发期辅助
// 手动推进动画：隐藏窗口里 rAF 基本不跑，截图工具得自己把时间轴走一遍，
// 否则拍到的永远是第一帧（伸展动作根本抬不起来）
window.__devStep = (frames, stepMs, restart) => {
  const ms = stepMs || 1000 / 60;
  st.manual = true; // 交给这里驱动，rAF 不再自己覆盖画面
  // restart：把动作的起拍点拉到这一帧，截图相位才算得准
  if (restart && st.stretchPart) st.stretchT0 = clock + ms / 1000;
  const t0 = clock;
  for (let i = 1; i <= frames; i++) {
    const t = t0 + (i * ms) / 1000;
    update(ms / 1000, t);
    updateFlames(ms / 1000);
    render(t);
  }
  return clock;
};
window.__devResume = () => {
  st.manual = false;
};
window.__setWidth = (w) => {
  st.W = w;
  if (dragonImg && dragonImg.complete) rebuildDragon();
  push3d();
};
window.__forceFacing = (v) => {
  st.facing = v;
  st.facingTarget = v;
  push3d();
};
// 截图/测试用：假装「沿喷火方向只剩 v 像素」（v=Infinity 表示不限）
window.__setFireRoom = (v) => {
  const n = Number(v);
  roomOverride = Number.isFinite(n) ? Math.max(0, n) : null;
};
// 检查画面边缘有没有被裁掉的内容（测试用）：返回外圈若干像素里最大的 alpha
window.__clipProbe = (band) => {
  const b = Math.max(1, band || 2);
  const w = canvas.width;
  const h = canvas.height;
  // 用一张专门做回读的临时画布，避免拉低正常渲染的性能
  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  const g = tmp.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0);
  const d = g.getImageData(0, 0, w, h).data;
  let max = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const edge = x < b || x >= w - b || y < b || y >= h - b;
      if (!edge) {
        x = w - b - 1;
        continue;
      }
      const a = d[(y * w + x) * 4 + 3];
      if (a > max) max = a;
    }
  }
  return max;
};

// 龙实际画到了窗口的哪个高度：返回最底部不透明像素离画布底边的距离（px）。
// 正常应该 ≈ BOTTOM_PADDING（脚踩在地上）；如果明显偏大，说明龙浮在窗口中间。
window.__inkBottom = () => {
  const tmp = document.createElement('canvas');
  tmp.width = canvas.width;
  tmp.height = canvas.height;
  const g = tmp.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0);
  const d = g.getImageData(0, 0, tmp.width, tmp.height).data;
  for (let y = tmp.height - 1; y >= 0; y--) {
    for (let x = 0; x < tmp.width; x++) {
      if (d[(y * tmp.width + x) * 4 + 3] > 24) {
        return Math.round((tmp.height - 1 - y) / DPR);
      }
    }
  }
  return null;
};

window.__probe = () => ({
  W: st.W,
  H: st.H,
  mode: st.mode,
  facing: st.facing,
  facingTarget: st.facingTarget,
  state: st.state,
  squash: st.squash,
  dragging: st.dragging,
  roaming: st.roaming,
  wall: st.wall,
  wallShift: st.wallShift,
  flames: flames.length,
  jets: flames.filter((f) => f.jet).length,
  flameMaxR: flames.reduce((m, f) => Math.max(m, f.r), 0),
  fireRoom: fireLimit,
  fireFit,
  breathLeft,
  breathTotal,
  ghost: pose.dash > 0.12,
  pose: { crouch: pose.crouch, dash: pose.dash, breathe: pose.breathe },
  stretch: { part: st.stretchPart, w: st.stretchW, t0: st.stretchT0 },
  lastSlam: st.lastSlam || null,
  bodyPad: BODY_PAD,
  lastIgnore: st.lastIgnore,
  canvasW: CSS_W,
  canvasH: CSS_H,
  bottomPad: BOTTOM_PADDING,
  top: CSS_H - BOTTOM_PADDING - st.H,
});

boot();
