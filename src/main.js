'use strict';

const { app, BrowserWindow, ipcMain, screen, Menu, Tray, nativeImage, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const roamCore = require('./roam');

// ---------------------------------------------------------------- 常量
const DRAGON_RATIO = 428 / 1120; // 素材宽高比

// 窗口尺寸**恒定**，喷火/伸展都不再换几何。
// 换几何的那一瞬间，系统先把窗口挪到新位置、画布要等下一帧才按新尺寸重画，
// 中间那一帧看到的就是「龙闪到别处又闪回来」——所以按最大需要一次给足：
//   左右：够火柱飞出去（可见射程约 0.65W，这里给 0.72W）
//   上方：够喷火抬头、伸展抬身（伸展最大 0.34H，喷火 0.62H）
const WIN_SIDE_RATIO = 0.72; // 相对龙宽
const WIN_TOP_RATIO = 0.62; // 相对龙高
const PAD_BOTTOM = 8;
// 火停了粒子还要飘 0.7 秒左右，窗口得撑到最后一口火散完再收回，
// 否则收窗那一瞬间还在空中的火苗会被裁掉
const FLAME_TAIL = 800;
// 哪些状态属于「伸展」（ roam 层是唯一来源，别两边各写一份 ）
const STRETCH_STATES = new Set(roamCore.STRETCH);
const STRETCH_TAIL = 320;
const BOTTOM_GAP = 8; // 龙脚离屏幕可用区底边的距离

// 嘴在素材里的横向位置（和渲染层 MOUTH_U 同值）
const MOUTH_U = 0.023;
// 火一点都不能被裁 → 前方没有空间时火会被收成 0，看起来就是「张嘴不喷」。
// 所以开喷前先量一下：前方不足这个宽度就别对着屏幕边喷，转个身再喷。
const FIRE_MIN_ROOM_RATIO = 0.34; // 相对龙宽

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
  mode: '2d', // '2d'（默认，平面贴图）/ '3d'（三维模型）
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
    mode: 'Style',
    mode2d: '2D sprite',
    mode3d: '3D model',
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
    mode: '模式',
    mode2d: '2D 平面',
    mode3d: '3D 模型',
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
function dragonWidth() {
  const base = SCALE_PRESETS[state.scale].width;
  return state.sleepy ? Math.max(120, Math.round(base * SLEEP_SHRINK)) : base;
}

// 窗口内的布局：龙水平居中，脚踩在「窗口底边往上 bottom」的位置。
// 参数保留只为兼容旧调用点 —— 尺寸已经跟动作无关了（见上方注释）。
function metrics() {
  const w = dragonWidth();
  const h = Math.round(w * DRAGON_RATIO);
  const side = Math.round(w * WIN_SIDE_RATIO);
  const top = Math.round(h * WIN_TOP_RATIO);
  return {
    w,
    h,
    side,
    top,
    bottom: PAD_BOTTOM,
    winW: w + side * 2,
    winH: h + top + PAD_BOTTOM,
  };
}

// ---------------------------------------------------------------- 火的可用空间
// 火画在龙自己的窗口里，窗口的透明边可以伸到屏幕外 —— 但屏幕外的像素不会被画出来。
// 所以「火能飞多远」不是主进程能替渲染层算的（嘴在本地坐标里，爬墙还带旋转），
// 这里只负责把窗口位置 + 工作区喂过去，渲染层自己射线量距离。
function sendFireFrame(pet, win) {
  const b = win.getBounds();
  const area = pickArea(b.x + b.width / 2, b.y + b.height / 2);
  const key = `${b.x},${b.y},${b.width},${b.height},${area.x},${area.y},${area.width},${area.height}`;
  if (key === pet.fireFrameKey) return;
  pet.fireFrameKey = key;
  win.webContents.send('pet:fire-frame', {
    x: b.x,
    y: b.y,
    ax: area.x,
    ay: area.y,
    aw: area.width,
    ah: area.height,
  });
}

// ---------------------------------------------------------------- 开喷前看方向
// 嘴 → 喷火方向的屏幕还有多少空间
function fireRoomAhead(bodyX, area, m, facing) {
  const mouthX = facing < 0 ? bodyX + m.w * MOUTH_U : bodyX + m.w * (1 - MOUTH_U);
  return facing < 0 ? mouthX - area.x : area.x + area.width - mouthX;
}

// 前方贴着屏幕边时，零裁切会把火收成一只张嘴（看起来就是"没喷出来"）。
// 那就转个身朝空间大的那边喷 —— 龙不会对着墙打喷嚏。
// 返回 true 表示已经掉了头。
function faceOpenSide(pet, bodyX, area, m) {
  const f = pet.roam.facing >= 0 ? 1 : -1;
  const here = fireRoomAhead(bodyX, area, m, f);
  if (here >= m.w * FIRE_MIN_ROOM_RATIO) return false;
  const there = fireRoomAhead(bodyX, area, m, -f);
  if (there < here + m.w * 0.2) return false; // 两边都窄，掉头也没用
  pet.roam.facing = -f;
  pet.roam.dir = -f;
  return true;
}

// 墙上的同一件事：火沿着墙（也就是龙身的长轴）喷，方向由 facing 决定。
// 只有「沿墙方向」会撞到屏幕角，所以只量这一条轴。
// alongStart = 龙身在墙上那一端的屏幕坐标（顶墙是 x，左右墙是 y）。
// 返回 true 表示掉了头。
function faceOpenSideOnWall(pet, alongStart, wall, area, w) {
  const f = pet.roam.facing >= 0 ? 1 : -1;
  const min = wall === 'top' ? area.x : area.y;
  const max = wall === 'top' ? area.x + area.width : area.y + area.height;
  // 头在两端时嘴的位置（MOUTH_U 贴着龙头那一侧）
  const mouthAt = (dir) => alongStart + (dir < 0 ? w * MOUTH_U : w * (1 - MOUTH_U));
  const roomAt = (dir) => (dir < 0 ? mouthAt(dir) - min : max - mouthAt(dir));
  const here = roomAt(f);
  if (here >= w * FIRE_MIN_ROOM_RATIO) return false;
  const there = roomAt(-f);
  if (there < here + w * 0.2) return false; // 两边都窄，掉头也没用
  pet.roam.facing = -f;
  pet.roam.dir = -f;
  pet.roam.vx = 0; // 别让本帧残留的速度下一帧把朝向又掰回去
  return true;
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

// 墙窗口的尺寸：左右墙 = 竖条（宽是龙「厚度」，高是龙「长度」），顶墙 = 横条倒挂。
// 沿墙方向同样一次给足：基础余量 + 喷火需要的射程（窗口尺寸恒定，喷火不再换几何）。
// along = 龙身两端到窗口边各留多少 → 窗口可以比屏幕还长，龙本体仍然留在屏幕里
// （跟地面一样：约束的是龙身，不是窗口）。
function wallMetrics(wall) {
  const w = dragonWidth();
  const h = Math.round(w * DRAGON_RATIO);
  const back = Math.round(w * 0.16) + 22; // 背侧余量：BODY_PAD + 伸展抬头 + 波浪，见渲染层
  const along = WALL_PAD_LEN + Math.round(w * WIN_SIDE_RATIO);
  if (wall === 'top') {
    return { w, h, along, winW: w + along * 2, winH: h + WALL_PAD_FOOT + back };
  }
  return { w, h, along, winW: h + WALL_PAD_FOOT + back, winH: w + along * 2 };
}

// 墙窗口该摆哪：贴墙那侧钉死在屏幕边，沿墙方向夹进工作区。
// 窗口沿墙方向比龙长得多（给火留射程），所以夹的是「龙身」：窗口允许探出屏幕
// 半个射程，否则大龙上墙后几乎没有可爬的行程。
//
// along 一律是「龙身沿墙的起点」的屏幕坐标（顶墙是 x，左右墙是 y），不是窗口坐标。
// 窗口坐标 = along - wm.along。所有吸墙入口（拖拽 / 甩 / 飞行 / 调试）都按这个口径传，
// 否则龙身上墙后会沿墙窜出 (along - 原来那个边距) 那么远 —— 左右墙约 0.48W + 24px。
function wallFrame(pet, wall, bodyAlong) {
  const win = pet.win;
  const [wx, wy] = win && !win.isDestroyed() ? win.getPosition() : [0, 0];
  const wm = wallMetrics(wall);
  const area = pickArea(wx + wm.winW / 2, wy + wm.winH / 2);
  if (wall === 'top') {
    const min = area.x;
    const max = Math.max(min, area.x + area.width - wm.w);
    const along = clamp(Math.round(bodyAlong), min, max);
    return { wm, along, winX: along - wm.along, winY: area.y };
  }
  const min = area.y;
  const max = Math.max(min, area.y + area.height - wm.w);
  const along = clamp(Math.round(bodyAlong), min, max);
  return {
    wm,
    along,
    winX: wall === 'left' ? area.x : area.x + area.width - wm.winW,
    winY: along - wm.along,
  };
}

// 墙上窗口坐标 → 地面窗口坐标（按龙脚中心对齐换算）
function floorCoordsFromWall(pet) {
  const wall = pet.roam.wall;
  const [wx, wy] = pet.win.getPosition();
  const wm = wallMetrics(wall);
  const winW = wm.winW;
  const winH = wm.winH;
  const m = metrics();
  const footX =
    wall === 'left' ? wx + WALL_PAD_FOOT : wall === 'right' ? wx + winW - WALL_PAD_FOOT : wx + winW / 2;
  const footY = wall === 'top' ? wy + WALL_PAD_FOOT : wy + winH / 2;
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
    state.mode = parsed.mode === '3d' ? '3d' : '2d'; // 老存档没有 mode → 默认 2D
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
    mode: state.mode,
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

// 窗口左上角（BrowserWindow 的 x/y）的合法范围。
// 和 bodyBounds 是同一件事的两种坐标写法：这里入参/出参都是窗口坐标，
// 内部把透明边减掉，所以窗口可以探出屏幕，龙本体留在工作区里。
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

// 「龙身」坐标（= 窗口坐标 + 固定边距）下的可动范围。
// 边界必须落在龙身上：窗口左右各有 0.72W 的透明边、上面有 0.62H，
// 这些边允许跑到屏幕外，但龙本体不行 —— 拿窗口坐标去约束龙身，
// 龙就会往屏幕边「里」钻（钻进墙里 / 脚悬在半空）。
function bodyBounds(m, [bx, by]) {
  const mm = m || metrics();
  const area = pickArea(bx + mm.w / 2, by + mm.h / 2);
  const minX = area.x;
  const maxX = Math.max(minX, area.x + area.width - mm.w);
  const minY = area.y;
  const maxY = Math.max(minY, area.y + area.height - BOTTOM_GAP - mm.h);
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
    fireFrameKey: null, // 上次下发给渲染层的窗口几何，变了才再发
    wallFireUntil: 0, // 墙上喷火（含余烬）还需要撑窗到什么时候
    wallShiftCur: 0, // 墙上撑窗时下发给渲染层的锚点补偿
    stretchUntil: 0, // 伸展动作（含位移收尾）还需要撑窗到什么时候
    lastState: '', // 上一帧的行为状态，用来抓「刚开喷」那一帧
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
    mode: state.mode,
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
    wallShift: pet ? pet.wallShiftCur || 0 : 0, // 墙上喷火撑窗时锚点补偿（相对窗口中心）
  };
}

// ---------------------------------------------------------------- 撑开窗口
// 历史遗留：以前喷火/伸展会把窗口撑大再收回。现在窗口尺寸恒定（见上方 WIN_* 注释），
// 这里只记一下当前姿态，不再碰窗口几何 —— 改尺寸就是「闪一下」的来源。
function applyPad(pet, mode) {
  pet.padMode = mode;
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
  const footY = wy + ch - PAD_BOTTOM;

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
    pet.wallFireUntil = 0; // 刚上墙别带着上一段火硬撑
    pet.wallShiftCur = 0;
    // wallPos 存的是龙身沿墙起点；wallFrame 负责换算成窗口坐标（沿墙方向要减掉 along）
    const f = wallFrame(pet, wall, pet.roam.wallPos);
    pet.roam.wallPos = f.along;
    win.setBounds({ x: f.winX, y: f.winY, width: f.wm.winW, height: f.wm.winH });
    // 墙上 roamPos 只做占位（stepWall 不读它），真正的位置是 wallPos + 窗口
    pet.roamPos = { x: f.winX, y: f.winY };
  } else {
    const m = metrics();
    const [wx, wy] = win.getPosition();
    // roamPos 是龙身坐标：下墙时主进程已经换算好；没有就用当前窗口位置补
    const from = pet.roamPos || { x: wx + m.side, y: wy + m.top };
    const bb = bodyBounds(m, [from.x, from.y]);
    const bx = Math.round(clamp(from.x, bb.minX, bb.maxX));
    const by = Math.round(clamp(from.y, bb.minY, bb.maxY));
    win.setBounds({ x: bx - m.side, y: by - m.top, width: m.winW, height: m.winH });
    pet.roamPos = { x: bx, y: by };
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
    const m0 = metrics();
    const pos = floorCoordsFromWall(pet); // 窗口坐标
    // 换算到龙身坐标再夹：否则龙会带着一整个透明边距沉到屏幕外面
    const bb = bodyBounds(m0, [pos.x + m0.side, pos.y + m0.top]);
    const bx0 = clamp(pos.x + m0.side, bb.minX, bb.maxX);
    const by0 = clamp(pos.y + m0.top, bb.minY, bb.maxY);
    roamCore.leaveWall(pet.roam);
    roamCore.fall(pet.roam, bb.maxY - by0);
    // 蹬墙一小步，别直直贴着墙皮往下蹭
    pet.roam.vx = wall === 'left' ? 70 : wall === 'right' ? -70 : pet.roam.rng() < 0.5 ? -70 : 70;
    pet.roam.wallCooldownUntil = now + WALL_DROP_COOLDOWN;
    pet.roamPos = { x: bx0, y: by0 };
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

  // 窗口尺寸恒定，龙身坐标 = 窗口坐标 + 固定的边距
  const m = metrics();
  let [wx, wy] = win.getPosition();
  const bx = wx + m.side;
  const by = wy + m.top;
  // 位置被外部改过（拖拽、切体型、系统挪动）就重新对齐浮点游标
  if (!pet.roamPos || Math.abs(Math.round(pet.roamPos.x) - bx) > 1 || Math.abs(Math.round(pet.roamPos.y) - by) > 1) {
    pet.roamPos = { x: bx, y: by };
  }

  const r = roamCore.step(pet.roam, pet.roamPos, bodyBounds(m, [bx, by]), dt, now, active);
  // 坐标一旦坏了就重置，不能让龙定死在 NaN 上
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) {
    pet.roamPos = null;
    return;
  }

  // 喷火：整个动作时长 + 余烬尾巴（窗口不用再撑，只用来判断要不要喂 fire-frame）
  if (r.state === 'breathe') {
    // 开喷的第一帧先看方向：前方贴屏幕边就掉头，别对着墙喷（否则火被收到看不见）
    if (pet.lastState !== 'breathe') {
      const area = pickArea(r.x + m.w / 2, r.y + m.h / 2);
      if (faceOpenSide(pet, r.x, area, m)) r.facing = pet.roam.facing;
    }
    pet.fireUntil = Math.max(pet.fireUntil, now + Math.max(600, r.duration || 0) + FLAME_TAIL);
  }
  pet.lastState = r.state;
  if (STRETCH_STATES.has(r.state)) {
    pet.stretchUntil = Math.max(pet.stretchUntil, now + Math.max(600, r.duration || 0) + STRETCH_TAIL);
  }
  const wantMode =
    active && now < pet.fireUntil ? 'fire' : active && now < pet.stretchUntil ? 'stretch' : 'normal';
  if (wantMode !== pet.padMode) applyPad(pet, wantMode);
  pet.roamPos = { x: r.x, y: r.y };

  const nx = Math.round(r.x) - m.side;
  const ny = Math.round(r.y) - m.top;
  if (nx !== wx || ny !== wy) {
    win.setPosition(nx, ny, false);
    markDirty();
  }
  // pet.x / pet.y 统一存「窗口坐标」，龙身坐标只在 roamPos 里用
  pet.x = Math.round(r.x) - m.side;
  pet.y = Math.round(r.y) - m.top;
  // 喷火期间把窗口位置同步给渲染层：屏幕外的像素画不出来，
  // 不做这件事的话窗口照样撑得很大、火却从屏幕边界处被硬切掉，越大的龙损失越多。
  if (now < pet.fireUntil) sendFireFrame(pet, win);
  else pet.fireFrameKey = null;
  if (r.landed) win.webContents.send('pet:landed');
  sendMotion(pet, r);
  heartbeat(pet, r, now);
}

// 墙上的一帧：沿墙爬动，窗口贴死屏幕边。
// 窗口尺寸恒定（沿墙方向一次给足喷火射程），每帧只平移 → 不会出现「闪一下」
function tickWall(pet, dt, now, active) {
  const win = pet.win;
  const wall = pet.wallMode;
  const wm = wallMetrics(wall);
  const [wx, wy] = win.getPosition();
  const area = pickArea(wx + wm.winW / 2, wy + wm.winH / 2);
  // 沿墙可动范围按龙身算（和地面 bodyBounds 同一个口径）：
  // 沿墙轴 = 龙身起点/终点落在工作区里；垂直墙那根轴由 at 钉死（窗口坐标）。
  const bWall =
    wall === 'top'
      ? {
          side: 'top',
          at: area.y,
          min: area.x,
          max: Math.max(area.x, area.x + area.width - wm.w),
        }
      : {
          side: wall,
          at: wall === 'left' ? area.x : area.x + area.width - wm.winW,
          min: area.y,
          max: Math.max(area.y, area.y + area.height - wm.w),
        };
  const r = roamCore.step(pet.roam, pet.roamPos, { wall: bWall }, dt, now, active);
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) {
    pet.roamPos = null;
    return;
  }
  pet.roamPos = { x: r.x, y: r.y };
  let nx, ny;
  const nw = wm.winW;
  const nh = wm.winH;
  // 沿墙方向：龙身坐标 - along = 窗口坐标（窗口两头各多出 along，留给火）
  if (wall === 'top') {
    nx = Math.round(r.x) - wm.along;
    ny = bWall.at;
  } else {
    ny = Math.round(r.y) - wm.along;
    nx = bWall.at;
  }
  if (r.state === 'breathe') {
    // 开喷第一帧看方向：沿着墙喷到角落照样会被零裁切收成「张嘴不喷」，
    // 跟地面一样掉个头再喷。龙身在墙上就从 along 开始占 w 那么长。
    if (pet.lastState !== 'breathe') {
      const alongStart = wall === 'top' ? r.x : r.y;
      if (faceOpenSideOnWall(pet, alongStart, wall, area, wm.w)) r.facing = pet.roam.facing;
    }
    // 喷火：动作时长 + 余烬尾巴都要留在撑开的窗口里
    pet.wallFireUntil = Math.max(pet.wallFireUntil, now + Math.max(600, r.duration || 0) + FLAME_TAIL);
  }
  pet.lastState = r.state;
  const fireOn = active && now < pet.wallFireUntil;
  const shift = 0;
  const [cw, ch] = win.getSize();
  if (cw !== nw || ch !== nh) {
    win.setBounds({ x: nx, y: ny, width: nw, height: nh });
  } else if (nx !== wx || ny !== wy) {
    win.setPosition(nx, ny, false);
  }
  if ((pet.wallShiftCur || 0) !== shift) {
    pet.wallShiftCur = shift;
    win.webContents.send('pet:config', getConfig(pet));
  }
  pet.x = nx;
  pet.y = ny;
  // 墙上喷火同理：把窗口几何喂给渲染层，它会按旋转后的方向自己量余量
  if (fireOn) sendFireFrame(pet, win);
  else pet.fireFrameKey = null;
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

function applyMode(mode) {
  const m = mode === '3d' ? '3d' : '2d';
  if (state.mode === m) return;
  state.mode = m;
  saveState();
  for (const pet of pets) {
    if (pet.win && !pet.win.isDestroyed()) pet.win.webContents.send('pet:config', getConfig(pet));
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

  // 松手贴边 → 吸上墙（顶/左/右，挑最近的那面）。
  // 判据用「龙身」的边到屏幕边的距离，不是脚底/身体中心：
  // 用脚底的话必须把龙整个拖到屏幕上方（看不见了）才可能吸天花板，
  // 位置也会跟松手的地方差半条龙。
  const bodyX = x + m.side;
  const bodyY = y + m.top;
  const near = [
    ['top', bodyY - area.y],
    ['left', bodyX - area.x],
    ['right', area.x + area.width - (bodyX + m.w)],
  ]
    .filter(([, d]) => d <= WALL_SNAP)
    .sort((a, b) => a[1] - b[1]);

  if (near.length) {
    const side = near[0][0];
    // 传龙身沿墙起点（顶墙 = 龙身 x，左右墙 = 龙身 y），wallFrame 再换算成窗口坐标
    roamCore.stickWall(pet.roam, side, side === 'top' ? bodyX : bodyY, Date.now());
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
  // roamPos 记龙身坐标（safe 是窗口坐标）
  pet.roamPos = { x: safe.x + m.side, y: safe.y + m.top };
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
  const modeItems = [
    { label: tr('mode2d'), type: 'radio', checked: state.mode !== '3d', click: () => applyMode('2d') },
    { label: tr('mode3d'), type: 'radio', checked: state.mode === '3d', click: () => applyMode('3d') },
  ];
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
    { label: tr('mode'), submenu: modeItems },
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

// 手动喷火（戳一下）：先把当前动作停住 —— 龙还在走/爬的话，火嘴会跟着窗口一路溜走。
// 墙上也喷：火沿墙喷，墙窗口两头本来就各留了 along 的射程，够喷；
// 只是火的账走 wallFireUntil（tickWall 才发 fire-frame），地面的账走 fireUntil。
function pokePet(pet, now) {
  if (!pet || !pet.roam) return;
  const t = now || Date.now();
  roamCore.halt(pet.roam, t, 750);
  if (pet.wallMode) {
    pet.wallFireUntil = Math.max(pet.wallFireUntil, t + 700 + FLAME_TAIL);
    if (pet.win && !pet.win.isDestroyed()) sendFireFrame(pet, pet.win); // 第一口就按实际余量收射程
    return;
  }
  pet.fireUntil = Math.max(pet.fireUntil, t + 700);
}

// 被戳：睡着就叫醒（顺便恢复大小），醒着就吐口小火
ipcMain.on('pet:poke', (event) => {
  const pet = petOf(event.sender);
  if (!pet || pet.dragging) return;
  if (state.sleepy) {
    setSleepy(false);
    return;
  }
  pokePet(pet);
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
      bodyBounds,
      centerAllPets,
      // 测试/排查用：把第 i 条龙吸到某面墙上 / 让它立刻掉下来
      stickWallFor: (i, side) => {
        const pet = pets[i];
        if (!pet || !pet.win || pet.win.isDestroyed()) return 'no pet';
        const [x, y] = pet.win.getPosition();
        const m = metrics(false);
        roamCore.stickWall(pet.roam, side, side === 'top' ? x + m.side : y + m.top, Date.now());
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
