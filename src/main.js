'use strict';

const { app, BrowserWindow, ipcMain, screen, Menu, Tray, nativeImage, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const roamCore = require('./roam');

// ---------------------------------------------------------------- 常量
const DRAGON_RATIO = 428 / 1120; // 素材宽高比

// 窗口分两种尺寸：
//   normal —— 紧贴龙身，只有几个像素余量，桌面看着干净
//   fire   —— 喷火时临时撑开，给火焰留出舞台（喷完立刻收回）
const PAD_NORMAL = { side: 32, top: 8, bottom: 8 };
// 火柱从嘴里冲出去最远接近一个龙宽（粒子阻力衰减后约 0.9W），
// 留窄了就会被窗口边缘硬切一刀 —— 所以按 1.0W 给，左右都够。
const FIRE_SIDE_RATIO = 1.0; // 相对龙宽
const FIRE_TOP_RATIO = 0.62; // 相对龙高
// 火停了粒子还要飘 0.7 秒左右，窗口得撑到最后一口火散完再收回，
// 否则收窗那一瞬间还在空中的火苗会被裁掉
const FLAME_TAIL = 800;
// 伸展：头/身子/尾巴要抬起来再砸下去，普通窗口只有 8px 上边距，一抬就顶到框外。
// 撑高一点给它活动的余地（渲染层最大抬起约 0.075W，龙高约 0.382W，这里给到 0.34H）
const STRETCH_TOP_RATIO = 0.34;
// 哪些状态属于「伸展」（ roam 层是唯一来源，别两边各写一份 ）
const STRETCH_STATES = new Set(roamCore.STRETCH);
// 伸展动作结束后位移还在衰减，窗口得多撑一会儿
const STRETCH_TAIL = 320;
const BOTTOM_GAP = 8; // 龙脚离屏幕可用区底边的距离

// 手动哄睡时整体缩到这个比例，趴在角落不挡屏幕
const SLEEP_SHRINK = 0.5;

const MAX_PETS = 8;

const SCALE_PRESETS = {
  xs: { width: 210, label: '很小', labelEn: 'Tiny' },
  s: { width: 320, label: '小', labelEn: 'Small' },
  m: { width: 400, label: '中', labelEn: 'Medium' },
  l: { width: 480, label: '大', labelEn: 'Large' },
};

const STATE_FILE = path.join(app.getPath('userData'), 'pet-state.json');
// v5：支持多条龙；坐标基准与「喷火撑开」相变，旧存档不再适用
const STATE_VERSION = 5;

let tray = null;
let quitting = false;
let summonWin = null;

// 全局设置（所有龙共用）+ 每条龙自己的坐标
const state = {
  v: STATE_VERSION,
  scale: 's',
  roaming: true,
  pinned: true,
  sleepy: false,
  lang: 'en', // 'en'（默认）/ 'zh'
  pets: [], // [{x, y}]
};

// ---------------------------------------------------------------- 多语言
// 菜单和召唤窗口的文案。默认英文；zh 的文案保持最初那套原话不动
const TEXT = {
  en: {
    sleep: (px) => `Sleepy time (they shrink to half — now ${px}px)`,
    wake: (px) => `Wake them up (now ${px}px)`,
    rest: 'Let them rest',
    resume: 'Resume playing',
    summon: (n, max) => `Summon / send away dragons… (${n}/${max})`,
    lineup: 'Line them up in a row',
    size: 'Size',
    pinned: 'Always on top',
    checkUpdates: 'Check for updates…',
    quit: 'Quit Long Dragon Desktop Pet',
  },
  zh: {
    sleep: () => '哄它们睡觉（会缩小一半）',
    wake: (px) => `叫醒它们（现在 ${px}px）`,
    rest: '让它们歇会儿',
    resume: '继续活动',
    summon: (n, max) => `召唤 / 送走龙…（${n}/${max}）`,
    lineup: '让它们回来站成一排',
    size: '体型',
    pinned: '始终置顶',
    checkUpdates: '检查更新…',
    quit: '退出 Long Dragon Desktop Pet',
  },
};

function tr(key, ...args) {
  const v = TEXT[state.lang === 'zh' ? 'zh' : 'en'][key];
  // 表里既有函数（带参数的动态文案）也有纯字符串
  return typeof v === 'function' ? v(...args) : v;
}

/** @type {Array<ReturnType<typeof makePet>>} */
const pets = [];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---------------------------------------------------------------- 尺寸
// 窗口内的布局：龙水平居中，脚踩在「窗口底边往上 bottom」的位置。
// side / top 是给火焰和抗锯齿留的透明边。
function dragonWidth() {
  const base = SCALE_PRESETS[state.scale].width;
  return state.sleepy ? Math.max(120, Math.round(base * SLEEP_SHRINK)) : base;
}

// mode: 'normal' | 'fire' | 'stretch'（也接受旧的 boolean，true = 喷火）
function metrics(mode) {
  const tag = mode === true ? 'fire' : mode === false || mode === undefined ? 'normal' : mode;
  const w = dragonWidth();
  const h = Math.round(w * DRAGON_RATIO);
  let side = PAD_NORMAL.side;
  let top = PAD_NORMAL.top;
  if (tag === 'fire') {
    side = Math.round(w * FIRE_SIDE_RATIO);
    top = Math.round(h * FIRE_TOP_RATIO);
  } else if (tag === 'stretch') {
    // 伸展只往上抬，左右不用撑，窗口只往上长
    top = Math.max(PAD_NORMAL.top, Math.round(h * STRETCH_TOP_RATIO));
  }
  return {
    w,
    h,
    side,
    top,
    bottom: PAD_NORMAL.bottom,
    winW: w + side * 2,
    winH: h + top + PAD_NORMAL.bottom,
  };
}

// ---------------------------------------------------------------- 爬墙
// 龙可以吸附在屏幕左/右边缘或顶上爬。窗口换成「竖条」：贴墙那侧只留 8px（同 BOTTOM_GAP），
// 背侧要容纳伸展抬头（0.075W）+ 离屏画布上下留白（14 + 0.085W），沿墙两端给长一点（冲刺残影会甩出 20px）。
const WALL_PAD_FOOT = 8;
const WALL_PAD_LEN = 24;
const WALL_SNAP = 64; // 松手时脚离屏幕边这么近就吸上墙
const WALL_DROP_COOLDOWN = 15000; // 下墙后多久之内不再自动吸墙（与 roam 层一致）
const THROW_MIN = 420; // 松手速度超过这个（px/s）才算「甩」，慢松手只是原地掉下来
const THROW_MAX = 1450; // 甩速上限，再快也只飞这么快（和 roam 层的 clamp 一致）

// 墙窗口的尺寸：左右墙 = 竖条（宽是龙「厚度」，高是龙「长度」），顶墙 = 横条倒挂
function wallMetrics(wall) {
  const w = dragonWidth();
  const h = Math.round(w * DRAGON_RATIO);
  const back = Math.round(w * 0.16) + 22; // 背侧余量：BODY_PAD + 伸展抬头 + 波浪，见渲染层
  if (wall === 'top') {
    return { w, h, winW: w + WALL_PAD_LEN * 2, winH: h + WALL_PAD_FOOT + back };
  }
  return { w, h, winW: h + WALL_PAD_FOOT + back, winH: w + WALL_PAD_LEN * 2 };
}

// 墙窗口该摆哪：贴墙那侧钉死在屏幕边，沿墙方向夹进工作区
function wallFrame(pet, wall, along) {
  const win = pet.win;
  const [wx, wy] = win && !win.isDestroyed() ? win.getPosition() : [0, 0];
  const wm = wallMetrics(wall);
  const area = pickArea(wx + wm.winW / 2, wy + wm.winH / 2);
  if (wall === 'top') {
    const min = area.x;
    const max = Math.max(min, area.x + area.width - wm.winW);
    return { wm, winX: clamp(Math.round(along), min, max), winY: area.y };
  }
  const min = area.y;
  const max = Math.max(min, area.y + area.height - wm.winH);
  return {
    wm,
    winX: wall === 'left' ? area.x : area.x + area.width - wm.winW,
    winY: clamp(Math.round(along), min, max),
  };
}

// 墙上窗口坐标 → 地面窗口坐标（按龙脚中心对齐换算）
function floorCoordsFromWall(pet) {
  const wall = pet.roam.wall;
  const [wx, wy] = pet.win.getPosition();
  const wm = wallMetrics(wall);
  const m = metrics(false);
  const footX =
    wall === 'left' ? wx + WALL_PAD_FOOT : wall === 'right' ? wx + wm.winW - WALL_PAD_FOOT : wx + wm.winW / 2;
  const footY = wall === 'top' ? wy + WALL_PAD_FOOT : wy + wm.winH / 2;
  return { x: Math.round(footX - m.side - m.w / 2), y: Math.round(footY - m.top - m.h) };
}

// ---------------------------------------------------------------- 状态持久化
// 存档读成功过，就说明「用户选择过」—— 包括选择了一条都不留。
// 只有真正首次运行时才凭空送一条龙，不然删到 0 条下次启动又会冒出来。
let restored = false;

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed.v !== STATE_VERSION) throw new Error('old');
    state.scale = SCALE_PRESETS[parsed.scale] ? parsed.scale : 's';
    state.roaming = parsed.roaming !== false;
    state.pinned = parsed.pinned !== false;
    state.sleepy = parsed.sleepy === true;
    state.lang = parsed.lang === 'zh' ? 'zh' : 'en';
    state.pets = Array.isArray(parsed.pets) ? parsed.pets.slice(0, MAX_PETS) : [];
    restored = true;
  } catch {
    /* 首次运行 / 旧版本存档，用默认值 */
  }
}

let dirty = false;

function markDirty() {
  dirty = true;
}

function snapshot() {
  return {
    v: STATE_VERSION,
    scale: state.scale,
    roaming: state.roaming,
    pinned: state.pinned,
    sleepy: state.sleepy,
    lang: state.lang,
    pets: pets.map((p) => ({ x: p.x, y: p.y })),
  };
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot(), null, 2), 'utf8');
    dirty = false;
  } catch (err) {
    console.error('保存状态失败:', err);
  }
}

// 移动时窗口每帧都在动，绝不能每帧写盘。改用「脏标记 + 低频落盘」。
function flushIfDirty() {
  if (!dirty) return;
  for (const p of pets) {
    if (p.dragging) return;
    if (!p.win || p.win.isDestroyed()) continue;
    const [x, y] = p.win.getPosition();
    p.x = x;
    p.y = y;
  }
  saveState();
}

// ---------------------------------------------------------------- 位置
function workAreaAround(x, y) {
  return screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }).workArea;
}

// 屏幕查询不必每帧问系统，但 Dock 显隐、菜单栏变化不发任何事件，只能定时复查
let areaCache = null;
let areaCachedAt = 0;
const AREA_TTL = 1000;

function pickArea(cx, cy) {
  const now = Date.now();
  if (
    !areaCache ||
    now - areaCachedAt > AREA_TTL ||
    cx < areaCache.x ||
    cx > areaCache.x + areaCache.width ||
    cy < areaCache.y ||
    cy > areaCache.y + areaCache.height
  ) {
    areaCache = workAreaAround(cx, cy);
    areaCachedAt = now;
  }
  return areaCache;
}

// 窗口左上角的合法范围 —— 约束的是「龙身」而不是整个窗口：
// 喷火时窗口会撑开一大圈透明区域，那部分允许跑到屏幕外，龙本体不许。
function boundsFor(m, origin) {
  const mm = m || metrics(false);
  const [x, y] = origin || [0, 0];
  const area = pickArea(x + mm.side + mm.w / 2, y + mm.top + mm.h / 2);

  const minX = area.x - mm.side;
  const maxX = Math.max(minX, area.x + area.width - mm.side - mm.w);
  const minY = area.y - mm.top;
  const maxY = Math.max(minY, area.y + area.height - BOTTOM_GAP - mm.top - mm.h);
  return { minX, maxX, minY, maxY, faceRoom: Math.round(mm.w * 0.6), canStick: true };
}

function clampToWorkArea(x, y, m) {
  const b = boundsFor(m, [x, y]);
  return { x: Math.round(clamp(x, b.minX, b.maxX)), y: Math.round(clamp(y, b.minY, b.maxY)) };
}

// 首次出现的落点：屏幕正中、站地上
function defaultPosition() {
  const area = screen.getPrimaryDisplay().workArea;
  const m = metrics(false);
  return {
    x: Math.round(area.x + (area.width - m.w) / 2 - m.side),
    y: Math.round(area.y + area.height - BOTTOM_GAP - m.h - m.top),
  };
}

// 新召唤的一条龙：随便找块空地站，别跟别人叠在一起
function randomGroundPosition() {
  const area = screen.getPrimaryDisplay().workArea;
  const m = metrics(false);
  const span = Math.max(0, area.width - m.w - 80);
  return {
    x: Math.round(area.x + 40 - m.side + Math.random() * span),
    y: Math.round(area.y + area.height - BOTTOM_GAP - m.h - m.top),
  };
}

// ---------------------------------------------------------------- 单条龙
function makePet(saved) {
  const pet = {
    win: null,
    roam: roamCore.createRoam(),
    roamPos: null, // 浮点位置：窗口坐标只能是整数，小数部分得自己攒着
    lastMotion: '',
    padMode: 'normal', // 窗口边距模式：normal / fire（喷火撑开）/ stretch（伸展撑高）
    wallMode: null, // 当前窗口框架：null = 地面横条 / 'left' | 'right' | 'top' = 墙上竖条
    dragging: false,
    dragTimer: null,
    dragOffset: { x: 0, y: 0 },
    dragVel: null, // 拖拽中的平滑手速（松手时甩出去用）
    dragLast: null,
    x: saved && Number.isFinite(saved.x) ? saved.x : null,
    y: saved && Number.isFinite(saved.y) ? saved.y : null,
    heartbeatAt: 0,
    fireUntil: 0, // 火焰（含余烬）还需要撑窗到什么时候
    stretchUntil: 0, // 伸展动作（含位移收尾）还需要撑窗到什么时候
  };
  if (state.sleepy) roamCore.sleepNow(pet.roam, Date.now());
  return pet;
}

function petOf(sender) {
  return pets.find((p) => p.win && !p.win.isDestroyed() && p.win.webContents === sender) || null;
}

function getConfig(pet) {
  const m = metrics(false);
  return {
    scale: state.scale,
    dragonWidth: m.w,
    roaming: state.roaming,
    sleepy: state.sleepy,
    pinned: state.pinned,
    windowWidth: m.winW,
    windowHeight: m.winH,
    sidePadding: m.side,
    topPadding: m.top,
    bottomPadding: m.bottom,
    facing: pet ? pet.roam.facing : -1,
    state: pet ? pet.roam.state : 'walk',
    wall: pet ? pet.roam.wall || null : null,
  };
}

// ---------------------------------------------------------------- 撑开窗口
// 龙的位置（水平中心 + 脚底）在切换前后必须一模一样，否则会看到它「跳」一下。
// mode: 'normal' | 'fire' | 'stretch'
function applyPad(pet, mode) {
  if (mode === pet.padMode) return;
  const win = pet.win;
  if (!win || win.isDestroyed() || pet.dragging) return;

  const before = metrics(pet.padMode);
  const [wx, wy] = win.getPosition();

  pet.padMode = mode;
  const after = metrics(mode);

  // 左右对称撑开、只往上长 → 只按边距差平移，纯整数运算，反复撑开收回也不会累积漂移
  const nx = wx - (after.side - before.side);
  const ny = wy - (after.top - before.top);

  win.setBounds({ x: nx, y: ny, width: after.winW, height: after.winH });
  // roamPos / pet.x/y 记的是龙身坐标，撑窗不改变龙身位置，这里什么都不用改
  markDirty();
}

// 切体型 / 哄睡：龙脚底与水平中心保持不动（它站在地上）。
// 直接用窗口真实几何反推，不依赖「切换前的 metrics」——切完再算也不会错位。
function relayout(pet) {
  const win = pet.win;
  if (!win || win.isDestroyed()) return;
  if (pet.wallMode) {
    // 墙上换体型/哄睡：先回地面再说（墙窗口的几何跟体型是另一套账）
    const pos = floorCoordsFromWall(pet);
    roamCore.leaveWall(pet.roam);
    pet.wallMode = null;
    pet.roam.wallCooldownUntil = Date.now() + WALL_DROP_COOLDOWN;
    roamCore.reset(pet.roam, Date.now());
    const m0 = metrics(false);
    const safe0 = clampToWorkArea(pos.x, pos.y, m0);
    win.setBounds({ x: safe0.x, y: safe0.y, width: m0.winW, height: m0.winH });
    pet.x = safe0.x;
    pet.y = safe0.y;
    pet.roamPos = null;
    pet.lastMotion = '';
  }
  if (pet.padMode !== 'normal') applyPad(pet, 'normal');

  const [wx, wy] = win.getPosition();
  const [cw, ch] = win.getSize();
  const centerX = wx + cw / 2; // 左右边距对称，窗口中心就是龙的中心
  const footY = wy + ch - PAD_NORMAL.bottom;

  const after = metrics(false);
  const target = clampToWorkArea(
    Math.round(centerX - after.winW / 2),
    Math.round(footY - after.h - after.top),
    after
  );

  win.setBounds({ x: target.x, y: target.y, width: after.winW, height: after.winH });
  pet.x = target.x;
  pet.y = target.y;
  pet.roamPos = null;
  pet.lastMotion = '';
  win.webContents.send('pet:config', getConfig(pet));
}

// ---------------------------------------------------------------- 动作下发
// 动作/朝向变化才通知渲染层，不必每帧都发
function sendMotion(pet, r) {
  const key = `${r.facing}|${r.state}`;
  if (key === pet.lastMotion) return;
  pet.lastMotion = key;
  if (pet.win && !pet.win.isDestroyed()) {
    pet.win.webContents.send('pet:motion', {
      facing: r.facing,
      state: r.state,
      duration: Math.round(r.duration || 0),
    });
  }
}

// ---------------------------------------------------------------- 主循环
let loopTimer = null;
let lastTick = 0;

function startLoop() {
  if (loopTimer) clearInterval(loopTimer);
  lastTick = Date.now();
  loopTimer = setInterval(tickAll, 16);
}

function stopLoop() {
  if (loopTimer) clearInterval(loopTimer);
  loopTimer = null;
}

function tickAll() {
  const now = Date.now();
  const dt = Math.min((now - lastTick) / 1000, 0.06);
  lastTick = now;
  for (const pet of pets.slice()) {
    try {
      tickPet(pet, dt, now);
    } catch (err) {
      if (process.env.PET_DEBUG) logDebug({ t: stamp(now), error: String(err && err.stack) });
    }
  }
}

// 换框：吸上墙 / 掉离墙。窗口尺寸、贴边位置、渲染层坐标系全部换一套，
// 这一帧直接摆好并发配置，下一帧再走正常 tick
function switchFrame(pet, wall) {
  const win = pet.win;
  pet.wallMode = wall;
  pet.lastMotion = '';
  if (wall) {
    const f = wallFrame(pet, wall, pet.roam.wallPos);
    pet.roam.wallPos = wall === 'top' ? f.winX : f.winY;
    win.setBounds({ x: f.winX, y: f.winY, width: f.wm.winW, height: f.wm.winH });
    pet.roamPos = { x: f.winX, y: f.winY };
  } else {
    const m = metrics(false);
    const [wx, wy] = win.getPosition();
    const from = pet.roamPos || { x: wx, y: wy };
    const safe = clampToWorkArea(from.x, from.y, m);
    win.setBounds({ x: safe.x, y: safe.y, width: m.winW, height: m.winH });
    pet.roamPos = { x: safe.x, y: safe.y };
  }
  win.webContents.send('pet:config', getConfig(pet));
  markDirty();
}

function tickPet(pet, dt, now) {
  const win = pet.win;
  if (!win || win.isDestroyed()) return;
  if (pet.dragging) return;

  const active = state.roaming && !state.sleepy;

  // 墙上待够了：整只掉回地面。先把坐标换算成横窗口坐标，再走通用换框逻辑
  if (pet.roam.wall && now >= pet.roam.wallUntil) {
    const wall = pet.roam.wall;
    const pos = floorCoordsFromWall(pet);
    const b = boundsFor(metrics(false), [pos.x, pos.y]);
    const fx = clamp(pos.x, b.minX, b.maxX);
    const fy = clamp(pos.y, b.minY, b.maxY);
    roamCore.leaveWall(pet.roam);
    roamCore.fall(pet.roam, b.maxY - fy);
    // 蹬墙一小步，别直直贴着墙皮往下蹭
    pet.roam.vx = wall === 'left' ? 70 : wall === 'right' ? -70 : pet.roam.rng() < 0.5 ? -70 : 70;
    pet.roam.wallCooldownUntil = now + WALL_DROP_COOLDOWN;
    pet.roamPos = { x: fx, y: fy };
  }

  // 换框（吸上墙 / 掉离墙 / 飞行吸附的下一帧）
  if (pet.roam.wall !== pet.wallMode) {
    switchFrame(pet, pet.roam.wall);
    return;
  }

  if (pet.wallMode) {
    tickWall(pet, dt, now, active);
    return;
  }

  const mNormal = metrics(false);
  // 撑窗只是边距变大，龙身坐标 = 窗口坐标 + 边距差
  const padDelta = (mode) => {
    if (mode === 'normal') return { side: 0, top: 0 };
    const m = metrics(mode);
    return { side: m.side - mNormal.side, top: m.top - mNormal.top };
  };

  let [wx, wy] = win.getPosition();
  let d = padDelta(pet.padMode);
  // roamPos 记的永远是「龙身」左上角（正常边距坐标系）。
  // 喷火撑窗时窗口左上角会往左上偏，要换算回龙身坐标再喂给行为逻辑，
  // 不然地面线会跟着窗口一起错位 —— 龙就沉到地下面去了。
  const bx = wx + d.side;
  const by = wy + d.top;
  // 位置被外部改过（拖拽、切体型、系统挪动）就重新对齐浮点游标
  if (!pet.roamPos || Math.abs(Math.round(pet.roamPos.x) - bx) > 1 || Math.abs(Math.round(pet.roamPos.y) - by) > 1) {
    pet.roamPos = { x: bx, y: by };
  }

  const r = roamCore.step(pet.roam, pet.roamPos, boundsFor(mNormal, [bx, by]), dt, now, active);
  // 坐标一旦坏了就重置，不能让龙定死在 NaN 上
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) {
    pet.roamPos = null;
    return;
  }

  // 喷火：整个动作时长 + 余烬尾巴，都要留在「撑开」的窗口里。
  // 手动戳出来的那口小火也算 —— 不然它一冒头就被正常窗口的边切掉。
  if (r.state === 'breathe') {
    pet.fireUntil = Math.max(pet.fireUntil, now + Math.max(600, r.duration || 0) + FLAME_TAIL);
  }
  // 伸展：抬起来的那一段不能顶出窗口上沿，动作结束后位移还在衰减，多撑一会儿
  if (STRETCH_STATES.has(r.state)) {
    pet.stretchUntil = Math.max(pet.stretchUntil, now + Math.max(600, r.duration || 0) + STRETCH_TAIL);
  }
  // 火焰要左右的空间，伸展只需要上面 —— 同时发生就让喷火优先
  const wantMode =
    active && now < pet.fireUntil ? 'fire' : active && now < pet.stretchUntil ? 'stretch' : 'normal';
  if (wantMode !== pet.padMode) {
    applyPad(pet, wantMode);
    // 窗口刚换了尺寸，左上角也跟着挪了；重新取一次，别按旧边距算位置
    [wx, wy] = win.getPosition();
    d = padDelta(pet.padMode);
  }
  pet.roamPos = { x: r.x, y: r.y };

  const nx = Math.round(r.x) - d.side;
  const ny = Math.round(r.y) - d.top;
  if (nx !== wx || ny !== wy) {
    win.setPosition(nx, ny, false);
    markDirty();
  }
  pet.x = Math.round(r.x);
  pet.y = Math.round(r.y);
  if (r.landed) win.webContents.send('pet:landed');
  sendMotion(pet, r);
  heartbeat(pet, r, now);
}

// 墙上的一帧：沿墙爬动，窗口贴死屏幕边。没有撑窗/落地那套账
function tickWall(pet, dt, now, active) {
  const win = pet.win;
  const wall = pet.wallMode;
  const wm = wallMetrics(wall);
  const [wx, wy] = win.getPosition();
  const area = pickArea(wx + wm.winW / 2, wy + wm.winH / 2);
  const bWall =
    wall === 'top'
      ? { side: 'top', at: area.y, min: area.x, max: Math.max(area.x, area.x + area.width - wm.winW) }
      : {
          side: wall,
          at: wall === 'left' ? area.x : area.x + area.width - wm.winW,
          min: area.y,
          max: Math.max(area.y, area.y + area.height - wm.winH),
        };
  const r = roamCore.step(pet.roam, pet.roamPos, { wall: bWall }, dt, now, active);
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) {
    pet.roamPos = null;
    return;
  }
  pet.roamPos = { x: r.x, y: r.y };
  const nx = Math.round(r.x);
  const ny = Math.round(r.y);
  if (nx !== wx || ny !== wy) {
    win.setPosition(nx, ny, false);
    markDirty();
  }
  pet.x = nx;
  pet.y = ny;
  sendMotion(pet, r);
  heartbeat(pet, r, now);
}

// 排查用：PET_DEBUG=1 时把行为状态按行落到 userData/debug.log
const stamp = (now) => new Date(now).toISOString().slice(11, 19);

function logDebug(obj) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'debug.log'), JSON.stringify(obj) + '\n');
  } catch {}
}

function heartbeat(pet, r, now) {
  if (!process.env.PET_DEBUG) return;
  // 排查「喷火时下沉」这类瞬时错位要更高频的采样
  const gap = process.env.PET_DEBUG_FAST ? 200 : 2000;
  if (!r || now - pet.heartbeatAt < gap) return;
  pet.heartbeatAt = now;
  const b = pet.win && !pet.win.isDestroyed() ? pet.win.getBounds() : null;
  logDebug({
    t: stamp(now),
    pets: pets.length,
    win: b ? `${b.width}x${b.height}` : null,
    // 窗口底边（= 龙脚所在高度）：喷火/伸展撑窗时这里必须纹丝不动
    foot: b ? Math.round(b.y + b.height) : null,
    state: r.state,
    phase: r.phase,
    left: Math.round(pet.roam.stateUntil - now),
    vx: Math.round(pet.roam.vx),
    x: Math.round(r.x),
    y: Math.round(r.y),
    padMode: pet.padMode,
    sleepy: state.sleepy,
    inAir: pet.roam.inAir,
  });
}

// ---------------------------------------------------------------- 窗口
function createPetWindow(pet) {
  const size = metrics(false);
  const initial =
    pet.x === null || pet.y === null ? randomGroundPosition() : clampToWorkArea(pet.x, pet.y, size);

  pet.x = initial.x;
  pet.y = initial.y;

  const win = new BrowserWindow({
    width: size.winW,
    height: size.winH,
    x: initial.x,
    y: initial.y,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: state.pinned,
    focusable: true,
    acceptFirstMouse: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  pet.win = win;
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (state.pinned) win.setAlwaysOnTop(true, 'floating');
  win.setIgnoreMouseEvents(true, { forward: true });

  win.on('closed', () => {
    const i = pets.indexOf(pet);
    if (i >= 0) pets.splice(i, 1);
    pet.win = null;
    markDirty();
  });

  return pet;
}

function spawnPet(saved) {
  if (pets.length >= MAX_PETS) return null;
  const pet = makePet(saved);
  pets.push(pet);
  createPetWindow(pet);
  return pet;
}

function addPets(n) {
  const room = MAX_PETS - pets.length;
  const count = clamp(Math.round(Number(n) || 0), 0, room);
  for (let i = 0; i < count; i++) spawnPet(null);
  if (count > 0) {
    saveState();
    refreshTrayMenu();
  }
  return count;
}

// 送走 n 条：从最晚召唤的那条开始收，先到的龙不动（它们的坐标/记忆都还在）
function removePets(n) {
  const count = clamp(Math.round(Number(n) || 0), 0, pets.length);
  for (let i = 0; i < count; i++) {
    const pet = pets[pets.length - 1];
    if (!pet) break;
    const win = pet.win;
    pet.win = null; // 先摘掉引用：closed 回调里就找不到它，不会重复 splice
    if (pet.dragTimer) clearInterval(pet.dragTimer);
    const idx = pets.indexOf(pet);
    if (idx >= 0) pets.splice(idx, 1);
    if (win && !win.isDestroyed()) win.destroy();
  }
  if (count > 0) {
    saveState();
    refreshTrayMenu();
  }
  return count;
}

function applyScale(key) {
  if (!SCALE_PRESETS[key]) return;
  state.scale = key;
  for (const pet of pets) relayout(pet);
  saveState();
  for (const pet of pets) {
    roamCore.reset(pet.roam, Date.now());
    pet.roamPos = null;
    pet.lastMotion = '';
  }
  refreshTrayMenu();
}

function applyPin(pinned) {
  state.pinned = pinned;
  for (const pet of pets) {
    if (pet.win && !pet.win.isDestroyed()) {
      if (pinned) pet.win.setAlwaysOnTop(true, 'floating');
      else pet.win.setAlwaysOnTop(false);
    }
  }
  saveState();
  refreshTrayMenu();
}

// 哄睡：集体趴下 + 缩小一半，不挡屏幕。点一下叫醒。
function setSleepy(on) {
  if (state.sleepy === on) return;
  state.sleepy = on;
  const now = Date.now();
  for (const pet of pets) {
    if (on) roamCore.sleepNow(pet.roam, now);
    else roamCore.wake(pet.roam, now);
    relayout(pet);
  }
  saveState();
  refreshTrayMenu();
}

function centerAllPets() {
  const area = screen.getPrimaryDisplay().workArea;
  const m = metrics(false);
  const total = pets.length;
  pets.forEach((pet, i) => {
    if (!pet.win || pet.win.isDestroyed()) return;
    if (pet.wallMode) {
      // 墙上的先叫回地面（窗口尺寸也要换回来，不能只挪位置）
      roamCore.leaveWall(pet.roam);
      pet.wallMode = null;
    }
    if (pet.padMode !== 'normal') applyPad(pet, 'normal');
    const slotW = area.width / Math.max(1, total);
    const x = Math.round(area.x + slotW * (i + 0.5) - m.w / 2 - m.side);
    const y = Math.round(area.y + area.height - BOTTOM_GAP - m.h - m.top);
    const safe = clampToWorkArea(x, y, m);
    pet.win.setBounds({ x: safe.x, y: safe.y, width: m.winW, height: m.winH });
    pet.x = safe.x;
    pet.y = safe.y;
    pet.roamPos = null;
    pet.lastMotion = ''; // 强制下一帧 motion 重发，别让渲染层沿用墙上的朝向换算
    roamCore.reset(pet.roam, Date.now());
    // 关键：渲染层只认 pet:config 里的 wall 字段（决定整条龙旋转着画）。
    // 窗口已经换回横的了，必须同步告诉它「不在墙上了」，否则它还按
    // 天花板/侧墙的姿态画 —— 就是「排完队有的龙倒着或断掉」的元凶
    pet.win.webContents.send('pet:config', getConfig(pet));
  });
  saveState();
}

// ---------------------------------------------------------------- 拖动
function startDragLoop(pet) {
  if (!pet.win || pet.win.isDestroyed()) return;
  if (pet.dragTimer) clearInterval(pet.dragTimer);

  // 从墙上抓起来：先回正再拖。窗口换回横的、姿态转回来、脚中心不动，
  // 拖着一条侧贴的龙走完全不像话
  if (pet.wallMode || pet.roam.wall) {
    const pos = floorCoordsFromWall(pet);
    roamCore.leaveWall(pet.roam);
    pet.wallMode = null;
    pet.roam.wallCooldownUntil = Date.now() + WALL_DROP_COOLDOWN;
    const m0 = metrics(false);
    pet.win.setBounds({ x: pos.x, y: pos.y, width: m0.winW, height: m0.winH });
    pet.x = pos.x;
    pet.y = pos.y;
    pet.roamPos = null;
    pet.lastMotion = '';
    pet.win.webContents.send('pet:config', getConfig(pet));
  }

  if (pet.padMode !== 'normal') applyPad(pet, 'normal');
  pet.dragging = true;
  const cursor = screen.getCursorScreenPoint();
  const [wx, wy] = pet.win.getPosition();
  pet.dragOffset = { x: cursor.x - wx, y: cursor.y - wy };
  // 手速追踪：指数平滑过的光标速度，松手时折算成甩出去的初速度
  pet.dragVel = { x: 0, y: 0 };
  pet.dragLast = { x: cursor.x, y: cursor.y, t: Date.now() };

  pet.dragTimer = setInterval(() => {
    if (!pet.win || pet.win.isDestroyed()) return stopDragLoop(pet);
    const c = screen.getCursorScreenPoint();
    pet.win.setPosition(Math.round(c.x - pet.dragOffset.x), Math.round(c.y - pet.dragOffset.y), false);
    const t = Date.now();
    const dt = (t - pet.dragLast.t) / 1000;
    if (dt > 0) {
      const k = 0.35; // 平滑系数：太快了抖、太慢了跟不上收尾的手势
      pet.dragVel.x += ((c.x - pet.dragLast.x) / dt - pet.dragVel.x) * k;
      pet.dragVel.y += ((c.y - pet.dragLast.y) / dt - pet.dragVel.y) * k;
    }
    pet.dragLast = { x: c.x, y: c.y, t };
  }, 12);
}

function stopDragLoop(pet) {
  if (pet.dragTimer) clearInterval(pet.dragTimer);
  pet.dragTimer = null;
  if (!pet.dragging) return;
  pet.dragging = false;
  const win = pet.win;
  if (!win || win.isDestroyed()) return;

  const [x, y] = win.getPosition();
  const m = metrics(false);
  const footX = x + m.side + m.w / 2;
  const footY = y + m.top + m.h;
  const area = pickArea(footX, footY);
  const dv = pet.dragVel || { x: 0, y: 0 };
  pet.dragVel = null;
  pet.dragLast = null;

  // 松手贴边 → 吸上墙（顶/左/右，挑最近的那面）
  const near = [
    ['top', footY - area.y],
    ['left', footX - area.x],
    ['right', area.x + area.width - footX],
  ]
    .filter(([, d]) => d <= WALL_SNAP)
    .sort((a, b) => a[1] - b[1]);

  if (near.length) {
    const side = near[0][0];
    roamCore.stickWall(pet.roam, side, side === 'top' ? x : y, Date.now());
    // wallMode 保持旧值不动：下一帧 tick 发现 roam.wall 变了，会走换框逻辑把窗口摆到位
    saveState();
    win.webContents.send('pet:drag-end');
    return;
  }

  const safe = clampToWorkArea(x, y);
  if (pet.wallMode) {
    // 从墙上被拖下来：窗口要换回横的（正常情况下上手时就回正了，这里是兜底）
    win.setBounds({ x: safe.x, y: safe.y, width: m.winW, height: m.winH });
    pet.wallMode = null;
  } else {
    win.setPosition(safe.x, safe.y, true);
  }
  pet.x = safe.x;
  pet.y = safe.y;
  saveState();
  const now = Date.now();
  const speed = Math.hypot(dv.x, dv.y);
  const b = boundsFor(metrics(false));
  if (speed >= THROW_MIN) {
    // 甩出去：手速变初速度，抛体飞行，撞墙/天花板会吸附
    const lift0 = Math.max(0, b.maxY - safe.y);
    roamCore.throwFrom(
      pet.roam,
      clamp(dv.x, -THROW_MAX, THROW_MAX),
      clamp(dv.y, -THROW_MAX, THROW_MAX),
      lift0,
      now
    );
  } else {
    // 被拎到半空就慢松手 → 掉回地面，不再原地悬着
    roamCore.reset(pet.roam, now);
    roamCore.fall(pet.roam, b.maxY - safe.y);
  }
  pet.roamPos = { x: safe.x, y: safe.y };
  win.webContents.send('pet:drag-end');
}

// ---------------------------------------------------------------- 召唤窗口
function openSummonWindow() {
  if (summonWin && !summonWin.isDestroyed()) {
    summonWin.show();
    summonWin.focus();
    return;
  }
  summonWin = new BrowserWindow({
    width: 372,
    height: 190,
    resizable: false,
    frame: false,
    transparent: true,
    // 透明窗口在 macOS 上，系统影子是照着窗口矩形画的 —— 卡片是圆角、
    // 窗口是方的，那一圈方影子就是「最外面那层黑描边」。关掉。
    hasShadow: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'summon-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  summonWin.loadFile(path.join(__dirname, 'renderer', 'summon.html'));
  summonWin.once('ready-to-show', () => {
    summonWin.show();
    summonWin.focus();
    sendSummonInfo();
  });
  summonWin.on('closed', () => {
    summonWin = null;
  });
}

function sendSummonInfo() {
  if (!summonWin || summonWin.isDestroyed()) return;
  summonWin.webContents.send('summon:info', {
    count: pets.length,
    room: MAX_PETS - pets.length,
    max: MAX_PETS,
    lang: state.lang,
  });
}

function closeSummonWindow() {
  if (summonWin && !summonWin.isDestroyed()) summonWin.close();
}

// ---------------------------------------------------------------- 菜单
function setLang(lang) {
  if (state.lang === lang) return;
  state.lang = lang === 'zh' ? 'zh' : 'en';
  saveState();
  refreshTrayMenu();
  // 召唤窗口开着的话，文案也跟着切
  sendSummonInfo();
}

function buildMenuTemplate() {
  const zh = state.lang === 'zh';
  const scaleItems = Object.entries(SCALE_PRESETS).map(([key, preset]) => ({
    label: zh
      ? `${preset.label}（${preset.width}px）`
      : `${preset.labelEn} (${preset.width}px)`,
    type: 'radio',
    checked: state.scale === key,
    click: () => applyScale(key),
  }));

  return [
    {
      label: state.sleepy ? tr('wake', dragonWidth()) : tr('sleep', dragonWidth()),
      click: () => setSleepy(!state.sleepy),
    },
    {
      label: state.roaming && !state.sleepy ? tr('rest') : tr('resume'),
      enabled: !state.sleepy,
      click: () => {
        state.roaming = !state.roaming;
        saveState();
        for (const pet of pets) {
          if (pet.win && !pet.win.isDestroyed()) pet.win.webContents.send('pet:config', getConfig(pet));
        }
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: tr('summon', pets.length, MAX_PETS),
      click: () => openSummonWindow(),
    },
    { label: tr('lineup'), click: () => centerAllPets() },
    { type: 'separator' },
    { label: tr('size'), submenu: scaleItems },
    {
      label: tr('pinned'),
      type: 'checkbox',
      checked: state.pinned,
      click: (item) => applyPin(item.checked),
    },
    {
      // 语言切换：两种语言下都双语标注，保证切得回来
      label: 'Language / 语言',
      submenu: [
        { label: 'English', type: 'radio', checked: state.lang === 'en', click: () => setLang('en') },
        { label: '中文', type: 'radio', checked: state.lang === 'zh', click: () => setLang('zh') },
      ],
    },
    {
      label: tr('checkUpdates'),
      click: () => {
        if (!app.isPackaged) return; // dev 下没有更新元数据
        manualUpdateCheck = true;
        autoUpdater.checkForUpdates().catch(() => {
          manualUpdateCheck = false;
        });
      },
    },
    { type: 'separator' },
    {
      label: tr('quit'),
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ];
}

function popupContextMenu(win) {
  const target = win && !win.isDestroyed() ? win : summonWindowForMenu();
  Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: target });
}

function summonWindowForMenu() {
  return BrowserWindow.getFocusedWindow() || (pets[0] && pets[0].win) || null;
}

// ---------------------------------------------------------------- 自动更新
// GitHub Releases 渠道：启动后自动检查。
// Windows：静默下载，退出时自动装（NSIS 未签名也支持）。
// macOS：没有付费证书装不了应用内自动更新，发现新版就弹窗带用户去下载页。
const { autoUpdater } = require('electron-updater');
const RELEASES_URL = 'https://github.com/RockeyLD/long-dragon-desktop-pet/releases/latest';
let manualUpdateCheck = false;

function sayUpdate(text) {
  dialog.showMessageBox({
    type: 'info',
    message: text,
    buttons: [state.lang === 'zh' ? '好' : 'OK'],
  });
}

function setupAutoUpdater() {
  // dev 里跑没有 app-update.yml，会直接抛错——只有打包版才启用
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = process.platform === 'win32';
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-downloaded', () => {
    sayUpdate(state.lang === 'zh' ? '新版本已下载，退出 Long Dragon Desktop Pet 时会自动安装。' : 'Update downloaded — it will install next time you quit Long Dragon Desktop Pet.');
  });

  autoUpdater.on('update-available', () => {
    if (process.platform === 'win32') return; // Windows 走上面的自动下载
    dialog
      .showMessageBox({
        type: 'info',
        message: state.lang === 'zh' ? '发现新版本，去下载页装最新版？' : 'A new version is available. Open the download page?',
        buttons: state.lang === 'zh' ? ['去下载', '先不了'] : ['Open page', 'Not now'],
        defaultId: 0,
      })
      .then(({ response }) => {
        if (response === 0) shell.openExternal(RELEASES_URL);
      });
  });

  autoUpdater.on('update-not-available', () => {
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      sayUpdate(state.lang === 'zh' ? '已经是最新版本。' : "You're on the latest version.");
    }
  });

  autoUpdater.on('error', (err) => {
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      sayUpdate(state.lang === 'zh' ? '检查更新失败（可能没联网）。' : 'Update check failed (are you online?).');
    }
    console.error('[updater]', err && err.message ? err.message : err);
  });

  // 启动 8 秒后自动检查，别抢开屏的资源
  setTimeout(() => {
    manualUpdateCheck = false;
    autoUpdater.checkForUpdates().catch(() => {});
  }, 8000);
}

// ---------------------------------------------------------------- 托盘
function createTray() {
  const iconPath = path.join(__dirname, '..', 'assets', 'trayTemplate.png');
  const image = nativeImage.createFromPath(iconPath);
  image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip('Long Dragon Desktop Pet');
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

// ---------------------------------------------------------------- IPC
ipcMain.on('pet:ready', (event) => {
  const pet = petOf(event.sender);
  if (pet) event.sender.send('pet:config', getConfig(pet));
});

ipcMain.on('pet:set-ignore', (event, ignore) => {
  const pet = petOf(event.sender);
  if (!pet || pet.dragging) return;
  pet.win.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
});

ipcMain.on('pet:drag-start', (event) => {
  const pet = petOf(event.sender);
  if (!pet) return;
  pet.win.setIgnoreMouseEvents(false);
  startDragLoop(pet);
});

ipcMain.on('pet:drag-stop', (event) => {
  const pet = petOf(event.sender);
  if (pet) stopDragLoop(pet);
});

// 被戳：睡着就叫醒（顺便恢复大小），醒着就吐口小火
ipcMain.on('pet:poke', (event) => {
  const pet = petOf(event.sender);
  if (!pet || pet.dragging) return;
  if (state.sleepy) {
    setSleepy(false);
    return;
  }
  if (pet.roam.wall) return; // 墙上不喷火（窗口几何是另一套账），渲染层自己抖一下
  // 手动喷火：当前动作先停下 —— 龙还在走的话，火的位置会跟着窗口飘
  pet.fireUntil = Math.max(pet.fireUntil, Date.now() + 700);
  roamCore.halt(pet.roam, Date.now(), 750);
});

ipcMain.on('pet:save-position', (event) => {
  const pet = petOf(event.sender);
  if (!pet || !pet.win || pet.win.isDestroyed()) return;
  const [x, y] = pet.win.getPosition();
  pet.x = x;
  pet.y = y;
  saveState();
});

ipcMain.on('pet:context-menu', (event) => {
  const pet = petOf(event.sender);
  popupContextMenu(pet ? pet.win : null);
});

ipcMain.on('pet:quit', () => {
  quitting = true;
  app.quit();
});

ipcMain.on('summon:info-request', () => sendSummonInfo());

ipcMain.on('summon:submit', (_event, n) => {
  const v = Math.round(Number(n) || 0);
  if (v > 0) addPets(v);
  else if (v < 0) removePets(-v);
  closeSummonWindow();
});

ipcMain.on('summon:cancel', () => closeSummonWindow());

// ---------------------------------------------------------------- 生命周期
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    for (const pet of pets) {
      if (pet.win && !pet.win.isDestroyed()) {
        pet.win.show();
        pet.win.setAlwaysOnTop(true, 'floating');
      }
    }
  });

  app.whenReady().then(() => {
    loadState();
    if (process.platform === 'darwin' && app.dock) app.dock.hide();

    const saved = restored ? state.pets : [{}];
    for (const s of saved) spawnPet(s);

    createTray();
    startLoop();
    setInterval(flushIfDirty, 3000);
    setupAutoUpdater();

    // 开发期开关：PET_SUMMON=3 一次召唤三条；PET_SLEEP=1 直接哄睡；PET_SUMMON_UI=1 打开召唤面板
    if (process.env.PET_SUMMON) addPets(Number(process.env.PET_SUMMON) || 0);
    if (process.env.PET_SLEEP === '1') setSleepy(true);
    if (process.env.PET_SUMMON_UI === '1') setTimeout(openSummonWindow, 400);

    screen.on('display-metrics-changed', () => {
      areaCache = null;
      for (const pet of pets) {
        if (pet.padMode !== 'normal') applyPad(pet, 'normal');
        const win = pet.win;
        if (!win || win.isDestroyed()) continue;
        if (pet.roam.wall) {
          roamCore.leaveWall(pet.roam); // 不动 wallMode：下一帧换框逻辑会把窗口摆回地面
          continue;
        }
        const [x, y] = win.getPosition();
        const safe = clampToWorkArea(x, y);
        if (safe.x !== x || safe.y !== y) win.setPosition(safe.x, safe.y, true);
        pet.roamPos = null;
        roamCore.reset(pet.roam);
      }
    });
  });

  app.on('window-all-closed', () => {
    if (quitting) app.quit();
  });

  // 排查用入口（仅 PET_DEBUG）：可以从调试器直接触发「站成一排」等操作并读窗口几何
  if (process.env.PET_DEBUG) {
    global.__petDebug = {
      pets,
      state,
      metrics,
      boundsFor,
      centerAllPets,
      // 测试/排查用：把第 i 条龙吸到某面墙上 / 让它立刻掉下来
      stickWallFor: (i, side) => {
        const pet = pets[i];
        if (!pet || !pet.win || pet.win.isDestroyed()) return 'no pet';
        const [x, y] = pet.win.getPosition();
        roamCore.stickWall(pet.roam, side, side === 'top' ? x : y, Date.now());
        return pet.roam.wall;
      },
      dropWallFor: (i) => {
        const pet = pets[i];
        if (!pet) return 'no pet';
        pet.roam.wallUntil = 0;
        return 'ok';
      },
      area: () => screen.getPrimaryDisplay().workArea,
      foot: (pet) => {
        const b = pet.win && !pet.win.isDestroyed() ? pet.win.getBounds() : null;
        return b ? Math.round(b.y + b.height) : null;
      },
      snapshot: () =>
        pets.map((p) => {
          const b = p.win && !p.win.isDestroyed() ? p.win.getBounds() : null;
          return b
            ? { x: b.x, y: b.y, w: b.width, h: b.height, foot: b.y + b.height, pad: p.padMode, wall: p.roam.wall, wallPos: p.roam.wallPos, state: p.roam.state, lift: p.roam.lift, inAir: p.roam.inAir }
            : null;
        }),
    };
  }

  app.on('before-quit', () => {
    quitting = true;
    for (const pet of pets) {
      if (pet.dragTimer) clearInterval(pet.dragTimer);
    }
    stopLoop();
    flushIfDirty();
  });
}
