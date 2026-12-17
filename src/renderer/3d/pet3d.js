'use strict';

/* ============================================================
   Long Dragon Desktop Pet — 3D 渲染层（WebGL / three.js）
   ── 模型 LD.glb + 顶点着色器变形，动作数学与 2D 版（pet.js）一致
   ── 由 pet.js 通过 window.Pet3D 驱动：状态/朝向/吸附墙/喷火空间全由它下发
   ── 首次切到 3D 才动态加载 three / 模型，2D 模式零开销
   ============================================================ */

// ============================================================
// 常量（模型坐标 = LD.glb 原坐标，x 沿身、y 侧向、z 向上；头在 +x）
// ============================================================
const XMIN = -9.02;
const XMAX = 93.8;
const LEN = XMAX - XMIN; // 102.82
const CX = (XMIN + XMAX) / 2; // 42.39 身体中心 x
const GROUND = -7.12; // 脚底 z
const UNIT0 = LEN / 520; // 模型单位/基准像素（WAVE/SLAM 常量用）
const WAVE_COUNT = 2.15;
const SLAM_CYCLE = 0.66;
const SLAM_AMP_WORLD = 520 * 0.058 * UNIT0; // 伸展基准幅度（模型单位）
const TAU = Math.PI * 2;

// 转身动画：真正绕身体竖轴转 180°（不是把模型瞬间镜像）。
// yaw 以「朝右 = 0，朝左 = π」为基准，动画期间连续累加、转完归一，所以模型材质颜色不会左右倒过来
const TURN_TIME = 0.4;
// 欠阻尼回弹：起步速度 0 → 冲过目标约 8.7%（≈15°）→ 轻轻荡回停住
const TURN_A = 5.5;
const TURN_B = 6.9;
const TURN_END = 1 - Math.exp(-TURN_A) * (Math.cos(TURN_B) + (TURN_A / TURN_B) * Math.sin(TURN_B));
function turnEase(p) {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const d = Math.exp(-TURN_A * p);
  return (1 - d * (Math.cos(TURN_B * p) + (TURN_A / TURN_B) * Math.sin(TURN_B * p))) / TURN_END;
}
let yaw = Math.PI;
let turning = false;
let turnFrom = Math.PI;
let turnTo = Math.PI;
let turnT = 0;

// 顺时针 / 逆时针等价比较（都按模 2π 算）
function sameAngle(x, y) {
  const d = ((x - y) % TAU + TAU) % TAU;
  return d < 1e-4 || d > TAU - 1e-4;
}
function faceAngle(sign) {
  return sign > 0 ? 0 : Math.PI;
}

// 朝向变了：选一个方向（顺/逆时针随机各半）转过去
function setFacing(sign, instant) {
  if (!instant && sign === S.facing) return;
  S.facing = sign;
  const want = faceAngle(sign);
  if (instant || !ready) {
    yaw = want;
    turning = false;
    turnFrom = turnTo = want;
    turnT = 0;
    return;
  }
  if (turning) {
    // 转到一半又改主意：从当前位置原路退回（终点 = 这趟的起点）
    if (sameAngle(turnFrom, want)) {
      const back = turnFrom;
      turnFrom = yaw;
      turnTo = back;
      turnT = 0;
      return;
    }
    if (sameAngle(turnTo, want)) return;
  }
  const dir = Math.random() < 0.5 ? 1 : -1;
  turnFrom = yaw;
  turnTo = yaw + dir * Math.PI;
  turnT = 0;
  turning = true;
}

function updateTurn(dt) {
  if (!turning) return;
  turnT += dt;
  const p = clamp(turnT / TURN_TIME, 0, 1);
  yaw = turnFrom + (turnTo - turnFrom) * turnEase(p);
  if (p >= 1) {
    yaw = faceAngle(S.facing);
    turning = false;
  }
}

// 观察倾角：略微俯视 + 头微朝向镜头，让侧视图有立体感
const TILT_X = 0.28;
const TILT_YAW = 0.3;
const HALF_LEN = (XMAX - XMIN) / 2;
const BODY_RAD = 5.05;

// 加色混合（等价 2D 画布的 'lighter'）：颜色 += rgb * a，alpha += a
// 透明窗口下必须显式分开写 alpha 混合，否则 alpha 按 a² 累积、导出/合成会泛白
function additive(mat) {
  mat.blending = THREE.CustomBlending;
  mat.blendEquation = THREE.AddEquation;
  mat.blendSrc = THREE.SrcAlphaFactor;
  mat.blendDst = THREE.OneFactor;
  mat.blendEquationAlpha = THREE.AddEquation;
  mat.blendSrcAlpha = THREE.OneFactor;
  mat.blendDstAlpha = THREE.OneFactor;
  return mat;
}

// 每个动作的身体律动（与 pet.js 的 WAVE_BY_STATE 相同）
const WAVE = {
  walk: { speed: 2.8, amp: 1.0 },
  dash: { speed: 5.6, amp: 1.3 },
  fly: { speed: 2.3, amp: 1.25 },
  leapWall: { speed: 2.6, amp: 1.1 },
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
const STRETCH_KEYS = ['stretchHead', 'stretchBody', 'stretchTail'];
const STRETCH_PART = { stretchHead: 1, stretchBody: 2, stretchTail: 3 };

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const approach = (cur, target, rate, dt) => lerp(cur, target, clamp(dt * rate, 0, 1));
const fract = (x) => x - Math.floor(x);
const rand = (a, b) => a + Math.random() * (b - a);

// 窗口内布局（与 pet.js / 主进程一致）
const WALL_PAD_FOOT = 8;
const BOTTOM_PADDING = 8;

// ============================================================
// 着色器片段：顶点变形（主模型 / 残影共用）
// ============================================================
const VERT_PARS = `
uniform float uTime, uWaveSpeed, uWaveAmp;
uniform float uSlamPart, uSlamAmp, uSlamPhase, uSlamW;
uniform float uLookW, uSx, uSz, uLat, uShift, uLift;
varying float vBodyU;
`;
const vertBody = () => `
{
  vec3 P = transformed;
  float u = clamp((P.x - (${XMIN.toFixed(3)})) / (${LEN.toFixed(4)}), 0.0, 1.0);
  float pu = 1.0 - u;   // 0 = 嘴(头)  1 = 尾
  float env = pow(pu, 1.55) * 1.15;
  P.z += sin(pu * 6.28318530718 * ${WAVE_COUNT.toFixed(2)} - uTime * uWaveSpeed) * uWaveAmp * env;
  if (uSlamW > 0.001) {
    float reg = 0.0;
    if (uSlamPart < 1.5) reg = pow(1.0 - clamp((pu - 0.03) / 0.42, 0.0, 1.0), 1.35);
    else if (uSlamPart < 2.5) reg = pow(max(0.0, sin(3.14159265359 * clamp((pu - 0.16) / 0.62, 0.0, 1.0))), 1.15);
    else reg = pow(clamp((pu - 0.5) / 0.48, 0.0, 1.0), 1.5);
    float sp = fract(uSlamPhase);
    float h;
    if (sp < 0.52) h = -sin((sp / 0.52) * 1.57079632679);
    else if (sp < 0.74) { float kk = (sp - 0.52) / 0.22; h = -1.0 + 1.42 * kk * kk; }
    else { float kk = (sp - 0.74) / 0.26; h = 0.42 * (1.0 - kk) * (1.0 - kk); }
    P.z += -h * uSlamAmp * reg * uSlamW;
  }
  if (uLookW > 0.001) {
    float m = smoothstep(63.0, 73.0, P.x);
    float a = sin(uTime * 1.9) * 0.34 * uLookW * m;
    float ca = cos(a), sa = sin(a);
    vec2 d2 = P.xy - vec2(68.0, 0.0);
    P.x = 68.0 + d2.x * ca - d2.y * sa;
    P.y = d2.x * sa + d2.y * ca;
  }
  P.x = ${CX.toFixed(3)} + uShift + (P.x - ${CX.toFixed(3)}) * uSx;
  P.z = (${GROUND.toFixed(3)}) + (P.z - (${GROUND.toFixed(3)})) * uSz + uLift;
  P.y = P.y * uLat;
  transformed = P;
  vBodyU = u;
}
`;

// ------------------------------------------------------------ 运行状态（驱动者 = pet.js 的 sync）
const S = {
  mode: '2d',
  W: 320,
  facing: -1, // 已经过墙上朝向换算（与 pet.js 的 facingTarget 同口径）
  state: 'walk',
  duration: 0,
  wall: null,
  wallShift: 0,
  dragging: false,
};
const a = {
  state: 'walk',
  poseCrouch: 0,
  poseDash: 0,
  poseBreathe: 0,
  lookW: 0,
  stretchPart: 0,
  stretchT0: 0,
  stretchW: 0,
  waveSpeed: 2.8,
  waveAmp: 7.6 * UNIT0,
  pulseT: 99,
  pulseDur: 0.5,
  pulseAmp: 0,
  firePuff: 0,
  puffAcc: 0,
};
const pose = {
  sx: 1,
  sz: 1,
  lat: 1,
  shift: 0,
  lift: 0,
  waveSpeed: 2.8,
  waveAmp: 0,
  slamPart: 0,
  slamAmp: 0,
  slamPhase: 0,
  slamW: 0,
  lookW: 0,
};

// ------------------------------------------------------------ 渲染对象（init 后填充）
let ready = false;
let loading = false;
let running = false;
let manual = false;
let THREE = null;

let canvas = null;
let renderer = null;
let scene = null;
let camera = null;
let stage = null;
let tiltG = null;
let flipG = null;
let wrapG = null;
let rigG = null;
let mainU = null;
let MAT = null;
const ghosts = [];

let fireGroup = null;
let coneMesh = null;
let coneMat = null;
let pGeo = null;
let pMat = null;
let pPoints = null;
let pPos = null;
let pCol = null;
let pSize = null;
let pAlpha = null;
let glow = null;
let glowMat = null;
let fireLight = null;
const MAXP = 720;
const FIRE_REACH = LEN * 0.7; // 火最远射程（模型单位）= 0.7×龙宽 px
const MOUTH = { x: 93.4, y: 0, z: 4.56 };
const mouth = { x: 0, y: 0, z: 0 };
const flames = [];

let breathLeft = 0;
let breathAcc = 0;
let stateKey = '';
let fireFrame = null;
let fireLimitModel = Infinity;
let fireFit = 1;

let CSS_W = 0;
let CSS_H = 0;
let DPR = 1;
let elapsed = 0;
let tNow = 0;
let lastTs = 0;
let rafId = 0;

// ============================================================
// 工具：状态 → 姿态
// ============================================================
function fireK() {
  return clamp(S.W / 320, 0.45, 2.2);
}
// 1 屏幕像素 = 多少模型单位
function unitPx() {
  return LEN / S.W;
}
function pulse(amp, dur) {
  a.pulseT = 0;
  a.pulseDur = dur;
  a.pulseAmp = amp;
}

function settlePose() {
  const state = a.state;
  a.poseCrouch = state === 'crouch' ? 1 : state === 'sleep' ? 0.45 : 0;
  a.poseDash = state === 'dash' ? 1 : 0;
  a.poseBreathe = state === 'breathe' ? 1 : 0;
  a.lookW = state === 'look' ? 1 : 0;
  const part = STRETCH_PART[state] || 0;
  if (part) {
    a.stretchPart = part;
    a.stretchT0 = tNow;
    a.stretchW = 1;
  }
  const wave = WAVE[state] || WAVE.walk;
  a.waveSpeed = wave.speed;
  a.waveAmp = 7.6 * UNIT0 * wave.amp;
}

function applyState(key, durMs) {
  if (!WAVE[key]) key = 'walk';
  a.state = key;
  if (key === 'breathe') {
    breathLeft = clamp((durMs || 1100) / 1000, 0.4, 2.4);
    breathAcc = 0;
  } else {
    breathLeft = Math.min(breathLeft, 0.18);
  }
  const part = STRETCH_PART[key] || 0;
  if (part && part !== a.stretchPart) {
    a.stretchPart = part;
    a.stretchT0 = tNow;
  }
}

function updateAnim(dt) {
  const state = a.state;
  const targetCrouch = state === 'crouch' ? 1 : state === 'sleep' ? 0.45 : 0;
  a.poseCrouch = approach(a.poseCrouch, targetCrouch, 9, dt);
  a.poseDash = approach(a.poseDash, state === 'dash' ? 1 : 0, 16, dt);
  a.poseBreathe = approach(a.poseBreathe, state === 'breathe' ? 1 : 0, 11, dt);
  a.lookW = approach(a.lookW, state === 'look' ? 1 : 0, 6, dt);

  const part = STRETCH_PART[state] || 0;
  if (part && part !== a.stretchPart) {
    a.stretchPart = part;
    a.stretchT0 = tNow;
  }
  a.stretchW = approach(a.stretchW, part ? 1 : 0, 9, dt);
  if (!part && a.stretchW < 0.02) {
    a.stretchW = 0;
    a.stretchPart = 0;
  }

  const wave = WAVE[state] || WAVE.walk;
  a.waveSpeed = approach(a.waveSpeed, wave.speed, 4, dt);
  a.waveAmp = approach(a.waveAmp, 7.6 * UNIT0 * wave.amp, 4, dt);

  a.pulseT += dt;
  if (a.firePuff > 0) a.firePuff -= dt;
}

// 脉冲压扁系数 e：0=无变形，1=压到最扁；会回弹过冲（负值 = 微微拉长）
function pulseE() {
  if (a.pulseT >= a.pulseDur) return 0;
  const p = a.pulseT / a.pulseDur;
  if (p < 0.25) {
    const k = p / 0.25;
    return k * k * (3 - 2 * k);
  }
  const q = (p - 0.25) / 0.75;
  return Math.exp(-q * 4.2) * Math.cos(q * Math.PI * 2.4);
}

function computePose() {
  const c = a.poseCrouch;
  const d = a.poseDash;
  const b = a.poseBreathe;
  let sx = (1 + 0.1 * c + 0.11 * d) * (1 - 0.02 * b);
  let sz = (1 - 0.18 * c - 0.05 * d) * (1 + 0.015 * b);
  // 弹性压扁：竖向压扁、横向与纵向鼓出
  const e = pulseE();
  if (e !== 0) {
    const am = a.pulseAmp;
    sz *= 1 - am * e;
    sx *= 1 + 0.55 * am * e;
  }
  const lat = 1 / Math.sqrt(Math.max(0.05, sx * sz));
  // 冲刺前倾、喷火后坐，外加一点抖动（模型坐标 +x = 头 / 前进方向；换算成模型单位）
  const u = LEN / S.W;
  const shift = (9 * d - 4 * b + (b > 0.01 ? Math.sin(tNow * 46) * 1.1 * b : 0)) * u;

  pose.sx = sx;
  pose.sz = sz;
  pose.lat = lat;
  pose.shift = shift;
  pose.lift = 0; // 跳跃/飞行由主进程搬窗口，渲染层不再自己抬
  pose.waveSpeed = a.waveSpeed;
  pose.waveAmp = a.waveAmp;
  pose.lookW = a.lookW;

  const part = a.stretchW > 0.01 ? a.stretchPart : 0;
  const kPart = part === 1 ? 1.3 : part === 2 ? 1.0 : part === 3 ? 1.15 : 0;
  pose.slamPart = part;
  pose.slamAmp = SLAM_AMP_WORLD * kPart;
  pose.slamPhase = part ? fract((tNow - a.stretchT0) / SLAM_CYCLE) : 0;
  pose.slamW = a.stretchW;
}

function writeLayer(u, time, shift) {
  u.uTime.value = time;
  u.uWaveSpeed.value = pose.waveSpeed;
  u.uWaveAmp.value = pose.waveAmp;
  u.uSlamPart.value = pose.slamPart;
  u.uSlamAmp.value = pose.slamAmp;
  u.uSlamPhase.value = pose.slamPhase;
  u.uSlamW.value = pose.slamW;
  u.uLookW.value = pose.lookW;
  u.uSx.value = pose.sx;
  u.uSz.value = pose.sz;
  u.uLat.value = pose.lat;
  u.uShift.value = shift;
  u.uLift.value = pose.lift;
}

function slamCurveAt(p) {
  if (p < 0.52) return -Math.sin((p / 0.52) * Math.PI * 0.5);
  if (p < 0.74) {
    const k = (p - 0.52) / 0.22;
    return -1 + 1.42 * k * k;
  }
  const k = (p - 0.74) / 0.26;
  return 0.42 * (1 - k) * (1 - k);
}
const SLAM_REGION = {
  1: (pu) => Math.pow(1 - clamp((pu - 0.03) / 0.42, 0, 1), 1.35),
  2: (pu) => Math.pow(Math.sin(Math.PI * clamp((pu - 0.16) / 0.62, 0, 1)), 1.15),
  3: (pu) => Math.pow(clamp((pu - 0.5) / 0.48, 0, 1), 1.5),
};

// 把一个模型坐标点按当前姿态变形（与顶点着色器同一套公式；喷火/命中检测用）
function deformPoint(x, y, z) {
  const u = clamp((x - XMIN) / LEN, 0, 1);
  const pu = 1 - u;
  const env = Math.pow(pu, 1.55) * 1.15;
  z += Math.sin(pu * TAU * WAVE_COUNT - tNow * pose.waveSpeed) * pose.waveAmp * env;
  if (pose.slamW > 0.001 && pose.slamPart) {
    z += -slamCurveAt(pose.slamPhase) * pose.slamAmp * SLAM_REGION[pose.slamPart](pu) * pose.slamW;
  }
  if (pose.lookW > 0.001) {
    const m = clamp((x - 63) / 10, 0, 1);
    const mm = m * m * (3 - 2 * m);
    const ang = Math.sin(tNow * 1.9) * 0.34 * pose.lookW * mm;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const dx = x - 68;
    const dy = y;
    x = 68 + dx * ca - dy * sa;
    y = dx * sa + dy * ca;
  }
  x = CX + pose.shift + (x - CX) * pose.sx;
  z = GROUND + (z - GROUND) * pose.sz + pose.lift;
  y *= pose.lat;
  return [x, y, z];
}

// ============================================================
// 火的空间：屏幕上的可用射程（与 pet.js 同一套射线思路）
// ============================================================
function anchorFor(wall, shift) {
  if (wall === 'left') return { x: WALL_PAD_FOOT, y: CSS_H / 2 + shift, rot: Math.PI / 2 };
  if (wall === 'right') return { x: CSS_W - WALL_PAD_FOOT, y: CSS_H / 2 + shift, rot: -Math.PI / 2 };
  if (wall === 'top') return { x: CSS_W / 2 + shift, y: WALL_PAD_FOOT, rot: Math.PI };
  return { x: CSS_W / 2, y: CSS_H - BOTTOM_PADDING, rot: 0 };
}

function rayToBox(px, py, dx, dy, x0, y0, x1, y1) {
  let t = Infinity;
  if (dx > 1e-6) t = Math.min(t, (x1 - px) / dx);
  else if (dx < -1e-6) t = Math.min(t, (x0 - px) / dx);
  if (dy > 1e-6) t = Math.min(t, (y1 - py) / dy);
  else if (dy < -1e-6) t = Math.min(t, (y0 - py) / dy);
  return Math.max(0, t);
}

function updateFireFit(dt) {
  let limit = Infinity;
  if (fireFrame) {
    const k = S.W / LEN;
    const sign = S.facing >= 0 ? 1 : -1;
    // 嘴在本地画布（脚底中心原点，y 向下）里的位置（忽略观察倾角，误差是像素级）
    const lx = sign * (mouth.x - CX) * k;
    const ly = -(mouth.z - GROUND) * k;
    const an = anchorFor(S.wall, S.wallShift);
    const c = Math.cos(an.rot);
    const s = Math.sin(an.rot);
    const ox = an.x + lx * c - ly * s;
    const oy = an.y + lx * s + ly * c;
    const dx = sign * c;
    const dy = sign * s;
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
    const limPx = Math.max(0, Math.min(tCanvas, tScreen) - 4);
    limit = (limPx * LEN) / S.W;
  }
  fireLimitModel = limit;
  const wantFit = limit === Infinity ? 1 : clamp(limit / FIRE_REACH, 0.12, 1);
  fireFit = flames.length ? approach(fireFit, wantFit, 14, dt) : wantFit;
}

// ============================================================
// 火焰粒子
// ============================================================
function pushParticle(p) {
  if (flames.length >= MAXP) flames.shift();
  flames.push(p);
}

function spawnJet(m) {
  const U = unitPx();
  const FK = fireK();
  const k = 0.55 + 0.45 * Math.random();
  const speed = rand(340, 760) * k * FK * U * fireFit;
  const s1 = rand(-0.2, 0.2) * k;
  const s2 = rand(-0.26, 0.26) * k;
  pushParticle({
    x: m.x + rand(1, 12) * U,
    y: m.y + rand(-2.5, 2.5) * U,
    z: m.z + rand(-2.5, 2.5) * U,
    vx: speed * Math.cos(s1) * Math.cos(s2),
    vy: speed * Math.sin(s2) * 0.8,
    vz: speed * Math.sin(s1) + rand(8, 40) * FK * U,
    life: 0,
    max: rand(0.42, 0.82),
    r: rand(5, 9.5) * (0.85 + 0.3 * k) * FK * U,
    jet: true,
    ox: m.x,
  });
}

function spawnPuff(m) {
  const U = unitPx();
  const FK = fireK();
  const n = Math.max(6, Math.round(14 * FK * 0.72));
  for (let i = 0; i < n; i++) {
    const spread = rand(-0.42, 0.42);
    const speed = rand(130, 250) * FK * 0.72 * U * fireFit;
    pushParticle({
      x: m.x + rand(0, 5) * U,
      y: m.y + rand(-3, 3) * U,
      z: m.z + rand(-3, 3) * U,
      vx: speed * Math.cos(spread),
      vy: rand(-0.35, 0.35) * speed,
      vz: speed * Math.sin(spread) * 0.7 + rand(10, 30) * U,
      life: 0,
      max: rand(0.3, 0.5),
      r: rand(4, 9) * FK * 0.72 * U,
      jet: false,
      ox: m.x,
    });
  }
}

const C_YOUNG = [1.0, 0.941, 0.69];
const C_MID = [1.0, 0.784, 0.376];
const C_OLD = [0.973, 0.502, 0.22];
function ageColor(k) {
  if (k < 0.2) return C_YOUNG;
  if (k < 0.58) return C_MID;
  return C_OLD;
}

function updateFire(dt) {
  // 嘴的位置跟着变形走
  const mp = deformPoint(MOUTH.x, MOUTH.y, MOUTH.z);
  mouth.x = mp[0];
  mouth.y = mp[1];
  mouth.z = mp[2];

  updateFireFit(dt);

  // 喷火期间持续吐火
  if (breathLeft > 0) {
    breathLeft = Math.max(0, breathLeft - dt);
    breathAcc += dt * 420 * fireK();
    while (breathAcc >= 1) {
      spawnJet(mouth);
      breathAcc -= 1;
    }
  }
  // 戳一下的小火
  if (a.firePuff > 0) {
    a.firePuff -= dt;
    a.puffAcc = (a.puffAcc || 0) + dt * 260;
    while (a.puffAcc >= 1) {
      spawnPuff(mouth);
      a.puffAcc -= 1;
    }
  }

  // 粒子演化
  const U = unitPx();
  const FK = fireK();
  for (let i = flames.length - 1; i >= 0; i--) {
    const f = flames[i];
    f.life += dt;
    if (f.life >= f.max) {
      flames.splice(i, 1);
      continue;
    }
    f.x += f.vx * dt;
    f.y += f.vy * dt;
    f.z += f.vz * dt;
    const drag = 1 - 2.2 * dt;
    f.vx *= drag;
    f.vy *= drag;
    f.vz = f.vz * (1 - 1.2 * dt) + 46 * FK * U * dt; // 热气流往上托
  }

  // 写入缓冲
  let n = 0;
  for (let i = 0; i < flames.length && n < MAXP; i++, n++) {
    const f = flames[i];
    const k = f.life / f.max;
    const r = f.r * (f.jet ? 0.8 + 0.9 * k : 1 - k * 0.5);
    let al = (1 - k * 0.8) * (f.jet ? 0.5 : 0.85);
    // 射程用尽前逐粒淡出（不被硬切）
    if (fireLimitModel !== Infinity) {
      const ahead = f.x - f.ox + r;
      if (ahead > fireLimitModel) al *= clamp(1 - (ahead - fireLimitModel) / r, 0, 1);
    }
    const c = ageColor(k);
    pPos[n * 3] = f.x;
    pPos[n * 3 + 1] = f.y;
    pPos[n * 3 + 2] = f.z;
    pCol[n * 3] = c[0];
    pCol[n * 3 + 1] = c[1];
    pCol[n * 3 + 2] = c[2];
    pSize[n] = r * 2.0;
    pAlpha[n] = al;
  }
  pGeo.setDrawRange(0, n);
  pGeo.attributes.position.needsUpdate = true;
  pGeo.attributes.aColor.needsUpdate = true;
  pGeo.attributes.aSize.needsUpdate = true;
  pGeo.attributes.aAlpha.needsUpdate = true;

  // 火柱
  const kB = a.poseBreathe;
  coneMesh.visible = kB >= 0.06;
  if (coneMesh.visible) {
    const flick = 0.92 + 0.08 * Math.sin(tNow * 29);
    const len = Math.min(LEN * 0.17 * kB * flick * fireFit, Math.max(0, fireLimitModel));
    const wid = LEN * 0.05 * (428 / 1120) * 1.25 * (0.95 + 0.05 * Math.sin(tNow * 37));
    coneMesh.position.set(mouth.x + 0.9, mouth.y, mouth.z);
    coneMesh.scale.set(Math.max(0.001, len), wid, wid);
    coneMat.uniforms.uK.value = kB;
    coneMat.uniforms.uFlick.value = 1;
    coneMat.uniforms.uFit.value = 1;
  }

  // 嘴口光晕
  glow.visible = kB >= 0.05;
  if (glow.visible) {
    const flicker = 0.82 + 0.18 * Math.sin(tNow * 42) + 0.08 * Math.sin(tNow * 97);
    let rU = 7 * FK * kB * Math.max(0.3, flicker) * U;
    if (fireLimitModel !== Infinity) rU = Math.min(rU, Math.max(0.05, fireLimitModel));
    glow.position.set(mouth.x + 0.6, mouth.y, mouth.z);
    glow.scale.set(rU * 2.6, rU * 2.6, 1);
    glowMat.opacity = 0.85 * kB;
  }

  // 橙色点光
  fireLight.intensity = 260 * kB * (0.85 + 0.15 * Math.sin(tNow * 42));
  fireLight.position.set(mouth.x + 2, mouth.y, mouth.z + 1);

  // 火全散完了就清掉位置信息，下次喷火等主进程重新发（同 2D）
  if (breathLeft <= 0 && !flames.length) fireFrame = null;
}

// ============================================================
// 视图变换（窗口布局与 2D 完全一致：脚底中心 = 视图锚点）
// ============================================================
function applyView() {
  const k = S.W / LEN;
  wrapG.scale.setScalar(k);
  // 绕身体竖轴的真实旋转：静止时 yaw = 0 / π，转身时扫过中间角度
  flipG.rotation.y = yaw;
  // 偏航随 yaw 连续变化（正侧视 ∓TILT_YAW，正对镜头时归零）
  const ty = -TILT_YAW * Math.cos(yaw);
  const th = yaw + ty;
  // 俯视 + 偏航会让近端身体沉到脚底平面以下：转身中「身长」转到朝镜头方向时沉得最深，
  // 按当前实际角度把俯视压平一点，保证底边始终不被裁（静止时就是原来的 TILT_X）
  const dipK = HALF_LEN * Math.sin(TILT_YAW) + BODY_RAD * Math.cos(TILT_YAW);
  const dipNow = HALF_LEN * Math.abs(Math.sin(th)) + BODY_RAD * Math.abs(Math.cos(th));
  const tx = Math.asin(Math.sin(TILT_X) * Math.min(1, dipK / Math.max(1e-6, dipNow)));
  tiltG.rotation.x = tx;
  tiltG.rotation.y = ty;
  // 抬高量用静止时的下沉量（不随转身上下浮动）；tx 已保证转身中下沉不超过它
  tiltG.position.y = Math.max(0, k * Math.sin(TILT_X) * dipK - 5);
  const an = anchorFor(S.wall, S.wallShift);
  stage.position.set(an.x - CSS_W / 2, CSS_H / 2 - an.y, 0);
  stage.rotation.z = -an.rot;
  if (pMat) pMat.uniforms.uPx.value = k * DPR;
}

// ============================================================
// 初始化（懒加载 three + 模型）
// ============================================================
function loadGLB(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      if (xhr.response && xhr.response.byteLength > 0) resolve(xhr.response);
      else reject(new Error('LD.glb 为空'));
    };
    xhr.onerror = () => reject(new Error('LD.glb 加载失败'));
    xhr.send();
  });
}

function makeLayer() {
  return {
    uTime: { value: 0 },
    uWaveSpeed: { value: 2.8 },
    uWaveAmp: { value: 0 },
    uSlamPart: { value: 0 },
    uSlamAmp: { value: 0 },
    uSlamPhase: { value: 0 },
    uSlamW: { value: 0 },
    uLookW: { value: 0 },
    uSx: { value: 1 },
    uSz: { value: 1 },
    uLat: { value: 1 },
    uShift: { value: 0 },
    uLift: { value: 0 },
  };
}

function buildMaterials() {
  // 主体模型：往模板缓冲写 1，残影只画在没被主体覆盖的像素上
  MAT = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.44,
    metalness: 0.05,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilFail: THREE.KeepStencilOp,
    stencilZFail: THREE.KeepStencilOp,
    stencilZPass: THREE.ReplaceStencilOp,
  });
  MAT.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, mainU);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + vertBody());
  };
  MAT.customProgramCacheKey = () => 'ld-deform-main';
}

// 冲刺残影：同几何、半透明加色，截掉头部只留后半身；模板测试裁掉被主体挡住的像素
function makeGhostMat() {
  const u = makeLayer();
  u.uCut = { value: 0.46 };
  const m = additive(
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      stencilWrite: true,
      stencilRef: 1,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp,
      stencilWriteMask: 0,
    })
  );
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + vertBody());
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vBodyU;\nuniform float uCut;')
      .replace(
        '#include <clipping_planes_fragment>',
        '#include <clipping_planes_fragment>\n  if (vBodyU > uCut) discard;'
      );
  };
  m.customProgramCacheKey = () => 'ld-deform-ghost';
  return { mat: m, u };
}

function buildEnvironment() {
  // 程序生成的等距柱状环境图 → PMREM，再叠主光（与 3D 查看器一致）
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 256);
  sky.addColorStop(0.0, '#eef4fa');
  sky.addColorStop(0.45, '#b9c6d4');
  sky.addColorStop(0.55, '#6b7683');
  sky.addColorStop(1.0, '#2b333c');
  g.fillStyle = sky;
  g.fillRect(0, 0, 512, 256);
  const blob = (x, y, rx, ry, al) => {
    const rg = g.createRadialGradient(x, y, 0, x, y, Math.max(rx, ry));
    rg.addColorStop(0, `rgba(255,255,255,${al})`);
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    g.save();
    g.translate(x, y);
    g.scale(rx / Math.max(rx, ry), ry / Math.max(rx, ry));
    g.translate(-x, -y);
    g.fillStyle = rg;
    g.beginPath();
    g.arc(x, y, Math.max(rx, ry), 0, Math.PI * 2);
    g.fill();
    g.restore();
  };
  blob(110, 80, 70, 46, 0.95);
  blob(380, 96, 60, 40, 0.55);
  blob(260, 20, 120, 30, 0.5);
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromEquirectangular(tex).texture;
  scene.environmentIntensity = 0.95;
  tex.dispose();
  pmrem.dispose();
}

function buildLights() {
  const key = new THREE.DirectionalLight(0xffffff, 1.35);
  key.position.set(220, 420, 330);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x9fd0ff, 0.35);
  fill.position.set(-390, 140, -270);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xc8ecff, 0.35);
  rim.position.set(-120, 230, -420);
  scene.add(rim);
}

function buildFire() {
  fireGroup = new THREE.Group();
  rigG.add(fireGroup);

  // 火柱（单位长度旋转体，沿 +x）
  const T = 28;
  const R = 18;
  const pos = [];
  const aT = [];
  const idx = [];
  const prof = (t) => Math.sin(Math.PI * Math.min(1, 0.12 + t * 0.88));
  for (let i = 0; i <= T; i++) {
    const t = i / T;
    const r = prof(t);
    for (let j = 0; j <= R; j++) {
      const ang = (j / R) * TAU;
      pos.push(t, Math.cos(ang) * r, Math.sin(ang) * r);
      aT.push(t);
    }
  }
  for (let i = 0; i < T; i++) {
    for (let j = 0; j < R; j++) {
      const i0 = i * (R + 1) + j;
      const i1 = i0 + R + 1;
      idx.push(i0, i1, i0 + 1, i1, i1 + 1, i0 + 1);
    }
  }
  const coneGeo = new THREE.BufferGeometry();
  coneGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  coneGeo.setAttribute('aT', new THREE.Float32BufferAttribute(aT, 1));
  coneGeo.setIndex(idx);
  coneMat = additive(
    new THREE.ShaderMaterial({
      uniforms: {
      uK: { value: 0 },
      uFlick: { value: 1 },
      uFit: { value: 1 },
      uC0: { value: new THREE.Color(1.0, 0.965, 0.776) },
      uC1: { value: new THREE.Color(1.0, 0.878, 0.47) },
      uC2: { value: new THREE.Color(1.0, 0.6, 0.2) },
    },
    vertexShader: `
      attribute float aT; varying float vT;
      void main(){ vT = aT; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
    `,
    fragmentShader: `
      varying float vT; uniform float uK, uFlick, uFit; uniform vec3 uC0, uC1, uC2;
      void main(){
        float t = vT;
        vec3 col = mix(uC0, uC1, smoothstep(0.0, 0.30, t));
        col = mix(col, uC2, smoothstep(0.30, 0.72, t));
        float a = mix(0.60, 0.26, smoothstep(0.0, 0.72, t)) * (1.0 - smoothstep(0.72, 1.0, t));
        a *= uK * uFlick;
        gl_FragColor = vec4(col * uFit, a);
      }
    `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
  );
  coneMesh = new THREE.Mesh(coneGeo, coneMat);
  coneMesh.frustumCulled = false;
  coneMesh.visible = false;
  fireGroup.add(coneMesh);

  // 粒子
  pPos = new Float32Array(MAXP * 3);
  pCol = new Float32Array(MAXP * 3);
  pSize = new Float32Array(MAXP);
  pAlpha = new Float32Array(MAXP);
  pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3).setUsage(THREE.DynamicDrawUsage));
  pGeo.setAttribute('aColor', new THREE.BufferAttribute(pCol, 3).setUsage(THREE.DynamicDrawUsage));
  pGeo.setAttribute('aSize', new THREE.BufferAttribute(pSize, 1).setUsage(THREE.DynamicDrawUsage));
  pGeo.setAttribute('aAlpha', new THREE.BufferAttribute(pAlpha, 1).setUsage(THREE.DynamicDrawUsage));
  pMat = additive(
    new THREE.ShaderMaterial({
      uniforms: { uPx: { value: 300 } },
    vertexShader: `
      attribute float aSize; attribute float aAlpha; attribute vec3 aColor;
      varying vec3 vC; varying float vA; uniform float uPx;
      void main(){
        vC = aColor; vA = aAlpha;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = max(1.0, aSize * uPx);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      varying vec3 vC; varying float vA;
      void main(){
        float d = length(gl_PointCoord - 0.5) * 2.0;
        float a = pow(max(0.0, 1.0 - d), 1.7);
        gl_FragColor = vec4(vC, a * vA);
      }
    `,
      transparent: true,
      depthWrite: false,
    })
  );
  pPoints = new THREE.Points(pGeo, pMat);
  pPoints.frustumCulled = false;
  fireGroup.add(pPoints);

  // 嘴口光晕 sprite
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,250,228,0.9)');
  gr.addColorStop(0.35, 'rgba(255,234,156,0.5)');
  gr.addColorStop(1, 'rgba(255,170,60,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  glowMat = additive(
    new THREE.SpriteMaterial({
      map: tex,
      transparent: true,
      depthWrite: false,
      opacity: 0,
    })
  );
  glow = new THREE.Sprite(glowMat);
  glow.visible = false;
  fireGroup.add(glow);

  // 火光照到龙头上的橙色点光
  fireLight = new THREE.PointLight(0xffa244, 0, 90, 1.8);
  fireGroup.add(fireLight);
}

async function init() {
  if (loading || ready) return;
  loading = true;
  try {
    THREE = await import('./three.module.js');
    const { GLTFLoader } = await import('./GLTFLoader.js');

    canvas = document.getElementById('pet3d');
    if (!canvas) throw new Error('缺少 #pet3d 画布');
    canvas.style.display = 'none';

    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      stencil: true,
      powerPreference: 'high-performance',
    });
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;

    scene = new THREE.Scene();
    camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 4000);
    camera.position.set(0, 0, 1000);
    camera.up.set(0, 1, 0);

    stage = new THREE.Group();
    scene.add(stage);
    tiltG = new THREE.Group();
    stage.add(tiltG);
    flipG = new THREE.Group();
    tiltG.add(flipG);
    wrapG = new THREE.Group();
    flipG.add(wrapG);
    rigG = new THREE.Group();
    rigG.rotation.x = -Math.PI / 2; // 模型 z-up → 世界 y-up
    rigG.position.set(-CX, -GROUND, 0); // 身体中心对齐脚底锚点
    wrapG.add(rigG);

    mainU = makeLayer();
    buildMaterials();
    buildEnvironment();
    buildLights();
    buildFire();

    // 模型：XHR 读 ArrayBuffer（file:// 下 fetch 不可用），再交给 GLTFLoader.parse
    const glbUrl = new URL('./LD.glb', import.meta.url).href;
    const buf = await loadGLB(glbUrl);
    const loader = new GLTFLoader();
    const gltf = await new Promise((resolve, reject) => loader.parse(buf, './', resolve, reject));
    const model = gltf.scene;
    rigG.add(model);

    const meshProto = [];
    model.traverse((o) => {
      if (o.isMesh) {
        o.material = MAT;
        o.frustumCulled = false;
        meshProto.push({ geo: o.geometry });
      }
    });

    // 残影 ×2
    for (let i = 0; i < 2; i++) {
      const { mat, u } = makeGhostMat();
      const grp = new THREE.Group();
      for (const m of meshProto) {
        const mesh = new THREE.Mesh(m.geo, mat);
        mesh.frustumCulled = false;
        grp.add(mesh);
      }
      grp.visible = false;
      rigG.add(grp);
      ghosts.push({ grp, mat, u, lag: 0.055 * (i + 1), alpha: i === 0 ? 0.22 : 0.1 });
    }

    ready = true;
    loading = false;

    // 同步此刻的驱动状态：进入时直接落到当前动作，不用从走路渐入
    stateKey = '';
    setFacing(S.facing, true);
    resize();
    const st0 = WAVE[S.state] ? S.state : 'walk';
    a.state = 'walk';
    a.stretchPart = 0;
    a.stretchW = 0;
    breathLeft = 0;
    applyState(st0, S.duration);
    settlePose();
    step(0);
    renderer.render(scene, camera);

    if (S.mode === '3d') startLoop();
  } catch (err) {
    loading = false;
    console.error('3D 模式初始化失败:', err);
  }
}

// ============================================================
// 渲染循环
// ============================================================
function step(dt) {
  tNow = elapsed;
  updateTurn(dt);
  updateAnim(dt);
  computePose();
  writeLayer(mainU, tNow, pose.shift);

  const d = a.poseDash;
  const u = LEN / S.W;
  for (let i = 0; i < ghosts.length; i++) {
    const g = ghosts[i];
    g.grp.visible = d > 0.12;
    if (!g.grp.visible) continue;
    writeLayer(g.u, tNow - g.lag, pose.shift - 20 * u * d * (i + 1));
    g.mat.opacity = g.alpha * d;
  }

  updateFire(dt);
  applyView();
  elapsed += dt;
}

function loop(ts) {
  if (!running) return;
  rafId = requestAnimationFrame(loop);
  if (manual) {
    lastTs = ts;
    return;
  }
  const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
  lastTs = ts;
  step(dt);
  renderer.render(scene, camera);
}

function startLoop() {
  if (running || !ready) return;
  canvas.style.display = 'block';
  running = true;
  manual = false;
  lastTs = performance.now();
  rafId = requestAnimationFrame(loop);
  window.dispatchEvent(new Event('pet3d-started'));
}

function stopLoop() {
  running = false;
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
  if (canvas) canvas.style.display = 'none';
}

function resize() {
  CSS_W = window.innerWidth || 1;
  CSS_H = window.innerHeight || 1;
  if (!ready) return;
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(DPR);
  renderer.setSize(CSS_W, CSS_H, false);
  camera.left = -CSS_W / 2;
  camera.right = CSS_W / 2;
  camera.top = CSS_H / 2;
  camera.bottom = -CSS_H / 2;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  applyView();
  // 尺寸变了缓冲会被清空：窗口被遮挡/节流时 rAF 可能不跑，这里补画一帧
  if (running && !manual) {
    step(0);
    renderer.render(scene, camera);
  }
}

// ============================================================
// 命中检测：把变形态的身体中线投影回画布，按「点到折线」判断
// ============================================================
const HIT_SAMPLES = [];
for (let x = -7; x <= 92; x += 3) {
  let z = 0;
  let r = 6;
  if (x >= 70) {
    z = 6.4;
    r = x > 84 ? 5.4 : 8.6;
  } else if (x >= -1) {
    z = 0;
    r = 6;
  } else {
    z = 2.2;
    r = 3.4;
  }
  HIT_SAMPLES.push({ x, z, r });
}
let _hv = null;

function modelToCanvas(mx, my, mz) {
  _hv.set(mx, my, mz);
  _hv.applyMatrix4(rigG.matrixWorld);
  _hv.project(camera);
  return { x: (_hv.x * 0.5 + 0.5) * CSS_W, y: (0.5 - _hv.y * 0.5) * CSS_H };
}

function hitTest(px, py) {
  if (!ready || S.mode !== '3d' || !running) return false;
  if (!_hv) _hv = new THREE.Vector3();
  scene.updateMatrixWorld();
  camera.updateMatrixWorld();
  const k = S.W / LEN;
  for (let i = 0; i < HIT_SAMPLES.length; i++) {
    const sp = HIT_SAMPLES[i];
    const p = deformPoint(sp.x, 0, sp.z);
    const c = modelToCanvas(p[0], p[1], p[2]);
    const rr = sp.r * k + 3;
    const dx = px - c.x;
    const dy = py - c.y;
    if (dx * dx + dy * dy <= rr * rr) return true;
  }
  return false;
}

// ============================================================
// 对外接口（pet.js → window.Pet3D）
// ============================================================
function sync(patch) {
  if (!patch) return;
  if (patch.mode) {
    const m = patch.mode === '3d' ? '3d' : '2d';
    if (m !== S.mode) {
      S.mode = m;
      if (m === '3d') {
        if (ready) startLoop();
        else if (!loading) init();
      } else {
        stopLoop();
      }
    }
  }
  if (typeof patch.W === 'number' && patch.W > 0) S.W = patch.W;
  if (typeof patch.facing === 'number') setFacing(patch.facing >= 0 ? 1 : -1, false);
  if (patch.wall !== undefined) S.wall = patch.wall || null;
  if (typeof patch.wallShift === 'number') S.wallShift = patch.wallShift || 0;
  if (typeof patch.dragging === 'boolean') S.dragging = patch.dragging;

  if (typeof patch.state === 'string') {
    const state = S.dragging ? 'walk' : patch.state;
    const dur = Math.round(patch.duration || 0);
    const key = state === 'breathe' ? state + '|' + dur : state;
    S.state = state;
    S.duration = dur;
    if (key !== stateKey) {
      stateKey = key;
      if (ready) applyState(state, dur);
    }
  }
  if (ready && S.mode === '3d' && !running) startLoop();
}

function setFireFrame(fr) {
  if (!fr) return;
  fireFrame = {
    x: Number(fr.x) || 0,
    y: Number(fr.y) || 0,
    ax: Number(fr.ax) || 0,
    ay: Number(fr.ay) || 0,
    aw: Number(fr.aw) || 0,
    ah: Number(fr.ah) || 0,
  };
}

function poke() {
  if (!ready) return;
  pulse(0.28, 0.5);
  a.firePuff = Math.max(a.firePuff, 0.32);
}

function landed() {
  if (!ready) return;
  pulse(0.26, 0.5);
}

// 开发/截图：手动推进时间轴（隐藏窗口 rAF 不跑）
function devStep(frames, stepMs) {
  if (!ready) return false;
  manual = true;
  const ms = stepMs || 1000 / 60;
  const n = Math.max(1, Math.round(frames || 1));
  for (let i = 0; i < n; i++) step(ms / 1000);
  renderer.render(scene, camera);
  return true;
}

function devResume() {
  manual = false;
  lastTs = performance.now();
}

function probe() {
  return {
    mode: S.mode,
    ready,
    running,
    manual,
    W: S.W,
    facing: S.facing,
    yaw,
    turning,
    turnFrom,
    turnTo,
    wall: S.wall,
    state: a.state,
    pose: { crouch: a.poseCrouch, dash: a.poseDash, breathe: a.poseBreathe },
    lookW: a.lookW,
    stretch: { part: a.stretchPart, w: a.stretchW },
    waves: { speed: a.waveSpeed, amp: a.waveAmp },
    breathLeft,
    flames: flames.length,
    jets: flames.filter((f) => f.jet).length,
    fireFit,
    fireLimit: fireLimitModel,
    mouth: [mouth.x, mouth.y, mouth.z],
    canvas: [CSS_W, CSS_H],
    t: elapsed,
  };
}

window.Pet3D = {
  sync,
  hitTest,
  poke,
  landed,
  setFireFrame,
  resize,
  devStep,
  devResume,
  probe,
};
window.dispatchEvent(new Event('pet3d-ready'));

// 模块加载前页面 resize 已经错过的话补一次
window.addEventListener('resize', () => {
  resize();
});
