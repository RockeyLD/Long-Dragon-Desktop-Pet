'use strict';

/* 纯逻辑单测：行为周期与多样性（src/roam.js），不需要 Electron。
   跑法：node test/roam.test.js
*/

const roamCore = require('../src/roam');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const BOUNDS = { minX: 0, maxX: 1000, minY: 0, maxY: 800 };
const DT = 1 / 60;

// 跑一段模拟，返回统计
function simulate(seconds, seed, startPos) {
  const roam = roamCore.createRoam(lcg(seed));
  let pos = startPos || { x: 500, y: BOUNDS.maxY };
  let now = 0;
  const states = new Map();
  const phases = new Set();
  let outOfBounds = 0;
  let offGround = 0;
  let landings = 0;
  let phaseChanges = 0;
  let stateChanges = 0;
  let lastPhase = null;
  let lastState = null;
  let walkFramesActive = 0;
  let framesActive = 0;
  let walkFramesQuiet = 0;
  let framesQuiet = 0;
  let travel = 0;
  let nan = 0;
  const maxVx = {};
  let stillFor = 0;
  let maxStill = 0;
  let flyFrames = 0;
  let maxAltitude = 0;
  let flyMinX = Infinity;
  let flyMaxX = -Infinity;

  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) {
    now += DT * 1000;
    const prevX = pos.x;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    maxVx[r.state] = Math.max(maxVx[r.state] || 0, Math.abs(roam.vx));
    if (roamCore.LIVELY[r.state]) stillFor = 0;
    else {
      stillFor += DT * 1000;
      maxStill = Math.max(maxStill, stillFor);
    }

    states.set(r.state, (states.get(r.state) || 0) + 1);
    if (lastPhase !== null && r.phase !== lastPhase) phaseChanges++;
    if (lastState !== null && r.state !== lastState) stateChanges++;
    lastPhase = r.phase;
    lastState = r.state;
    phases.add(r.phase);

    if (r.x < BOUNDS.minX - 0.01 || r.x > BOUNDS.maxX + 0.01 || r.y < BOUNDS.minY || r.y > BOUNDS.maxY) outOfBounds++;
    // 飞行是唯一允许离地的动作，其余时间必须踩在地上
    if (!roam.inAir && r.state !== 'fly' && Math.abs(r.y - BOUNDS.maxY) > 0.01) offGround++;
    if (r.state === 'fly') {
      flyFrames++;
      maxAltitude = Math.max(maxAltitude, BOUNDS.maxY - r.y);
      flyMinX = Math.min(flyMinX, r.x);
      flyMaxX = Math.max(flyMaxX, r.x);
    }
    if (r.landed) landings++;
    if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) nan++;
    if (r.phase === 'active') {
      framesActive++;
      if (r.state === 'walk') walkFramesActive++;
    } else {
      framesQuiet++;
      if (r.state === 'walk') walkFramesQuiet++;
    }
    travel += Math.abs(r.x - prevX);
  }

  return {
    roam,
    pos,
    states: [...states.keys()],
    counts: Object.fromEntries(states),
    phases: [...phases],
    phaseChanges,
    stateChanges,
    outOfBounds,
    offGround,
    landings,
    nan,
    travel,
    maxVx,
    maxStill,
    flyFrames,
    maxAltitude,
    flyMinX,
    flyMaxX,
    walkRatioActive: walkFramesActive / Math.max(1, framesActive),
    walkRatioQuiet: walkFramesQuiet / Math.max(1, framesQuiet),
  };
}

// ---------------------------------------------------------- 1. 长跑 120 秒
const long = simulate(120, 20261029);
check('全程踩在地面上', long.offGround === 0, `离地帧=${long.offGround}`);
check('全程不越界', long.outOfBounds === 0, `越界帧=${long.outOfBounds}`);
check('坐标始终有效', long.nan === 0, '');
check('确实在移动', long.travel > 300, `总位移=${Math.round(long.travel)}px`);

// ---------------------------------------------------------- 2. 多样性
check('出现至少 6 种动作', long.states.length >= 6, long.states.join('/'));
check(
  '所有动作（含三种伸展）都能出现',
  // leapWall 需要 canStick 才会真的起跳（假边界会转回 walk），由专项测试覆盖
  roamCore.STATES.filter((s) => s !== 'leapWall').every((s) => long.states.includes(s)),
  long.states.join('/')
);
check('乱飞时确实离地', long.maxAltitude > 120, `最高离地 ${Math.round(long.maxAltitude)}px`);
check(
  '乱飞会横跨整个屏幕',
  long.flyMaxX - long.flyMinX > BOUNDS.maxX * 0.35,
  `飞行横向跨度 ${Math.round(long.flyMaxX - long.flyMinX)}px`
);
check(
  '120 秒内动作切换 15~200 次（有变化但不抽风）',
  long.stateChanges >= 15 && long.stateChanges <= 200,
  `切换 ${long.stateChanges} 次  ${Object.entries(long.counts).map(([k, v]) => `${k}:${v}`).join(' ')}`
);

check(
  '不会长时间一动不动（< 20 秒）',
  long.maxStill < 20000,
  `最长静止 ${(long.maxStill / 1000).toFixed(1)}s，阈值 ${roamCore.STILL_QUIET_LIMIT / 1000}s + 当前动作时长`
);

// ---------------------------------------------------------- 3. 活动周期
check('两个阶段都出现过', long.phases.includes('active') && long.phases.includes('quiet'), long.phases.join('/'));
check('阶段会来回切换', long.phaseChanges >= 2, `切换 ${long.phaseChanges} 次`);
check(
  '活跃期走路明显多于安静期',
  long.walkRatioActive > long.walkRatioQuiet + 0.2,
  `活跃 ${(long.walkRatioActive * 100).toFixed(0)}% vs 安静 ${(long.walkRatioQuiet * 100).toFixed(0)}%`
);

// ---------------------------------------------------------- 4. 撞击边界 → 掉头
{
  const roam = roamCore.createRoam(lcg(5));
  roam.phaseUntil = 1e12; // 锁住阶段与动作，只看边界反应
  roam.state = 'walk';
  roam.stateUntil = 1e12;
  roam.dir = -1;
  roam.speed = 40;
  roam.vx = -40;
  let pos = { x: 3, y: BOUNDS.maxY };
  let facing = roam.facing;
  for (let i = 0; i < 20; i++) {
    const r = roamCore.step(roam, pos, BOUNDS, DT, i * 16, true);
    pos = { x: r.x, y: r.y };
    facing = r.facing;
  }
  check('撞到左边界 → 掉头朝右', roam.dir === 1 && facing === 1, `dir=${roam.dir} facing=${facing}`);

  roam.dir = 1;
  roam.vx = 40;
  pos = { x: BOUNDS.maxX - 3, y: BOUNDS.maxY };
  for (let i = 0; i < 20; i++) {
    const r = roamCore.step(roam, pos, BOUNDS, DT, i * 16, true);
    pos = { x: r.x, y: r.y };
    facing = r.facing;
  }
  check('撞到右边界 → 掉头朝左', roam.dir === -1 && facing === -1, `dir=${roam.dir} facing=${facing}`);
}

// ---------------------------------------------------------- 5. 跳跃会落地
{
  const roam = roamCore.createRoam(lcg(11));
  roam.phaseUntil = 1e12;
  roam.state = 'hop';
  roam.stateUntil = 1e12;
  let pos = { x: 500, y: BOUNDS.maxY };
  let peak = 0;
  let landings = 0;
  let now = 0;
  for (let i = 0; i < 90; i++) {
    now += DT * 1000;
    if (i === 60) roam.state = 'rest'; // 蹦够了自己收住，不用一直弹
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    peak = Math.max(peak, BOUNDS.maxY - r.y);
    if (r.landed) landings++;
  }
  check('蹦起来了', peak > 20, `峰值 ${peak.toFixed(1)}px`);
  check('高度合理（不飞走）', peak < 80, `峰值 ${peak.toFixed(1)}px`);
  check('最终落回地面', landings >= 1 && pos.y === BOUNDS.maxY, `落地 ${landings} 次，y=${pos.y.toFixed(1)}`);
}

// ---------------------------------------------------------- 6. 从高处掉落
{
  const roam = roamCore.createRoam(lcg(13));
  roam.phaseUntil = 1e12;
  roam.state = 'rest';
  roam.stateUntil = 1e12;
  let pos = { x: 400, y: 100 };
  roamCore.fall(roam, BOUNDS.maxY - pos.y);
  let now = 0;
  let landedAt = -1;
  for (let i = 0; i < 180; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    if (r.landed && landedAt < 0) landedAt = i;
  }
  check('被拎到半空会掉回地面', landedAt > 0 && pos.y === BOUNDS.maxY, `第 ${landedAt} 帧落地`);
}

// ---------------------------------------------------------- 7. 空间为零不崩
{
  const tight = { minX: 10, maxX: 10, minY: 20, maxY: 20 };
  const roam = roamCore.createRoam(lcg(17));
  let pos = { x: 10, y: 20 };
  let bad = 0;
  for (let i = 0; i < 300; i++) {
    const r = roamCore.step(roam, pos, tight, DT, i * 16, true);
    pos = { x: r.x, y: r.y };
    if (r.x !== 10 || r.y !== 20 || !Number.isFinite(r.x)) bad++;
  }
  check('屏幕比窗口还小时退化为固定点', bad === 0, `异常帧=${bad}`);
}

// ---------------------------------------------------------- 8. 暂停活动
{
  const roam = roamCore.createRoam(lcg(19));
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  // 先走起来
  for (let i = 0; i < 120; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
  }
  const before = pos.x;
  for (let i = 0; i < 120; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, false);
    pos = { x: r.x, y: r.y };
  }
  check('关掉活动后停在原地', Math.abs(pos.x - before) < 12, `位移 ${Math.abs(pos.x - before).toFixed(1)}px`);
}

// ---------------------------------------------------------- 9. 慢速也在动（浮点累积）
{
  const roam = roamCore.createRoam(lcg(23));
  roam.phaseUntil = 1e12;
  roam.state = 'walk';
  roam.stateUntil = 1e12;
  roam.dir = 1;
  roam.speed = 13;
  roam.vx = 13;
  const start = { x: 500, y: BOUNDS.maxY };
  let pos = start;
  for (let i = 0; i < 30; i++) {
    const r = roamCore.step(roam, pos, BOUNDS, DT, i * 16, true);
    pos = { x: r.x, y: r.y };
  }
  check('慢速行走不会因取整卡死', pos.x - start.x > 4, `30 帧走了 ${(pos.x - start.x).toFixed(1)}px`);
}

// ---------------------------------------------------------- 10. 冲刺明显快于走路
{
  function runLocked(state, speed, frames) {
    const roam = roamCore.createRoam(lcg(31));
    roam.phaseUntil = 1e12;
    roam.state = state;
    roam.stateUntil = 1e12;
    roam.dir = 1;
    roam.speed = speed;
    roam.vx = 0;
    let pos = { x: 100, y: BOUNDS.maxY };
    let peak = 0;
    for (let i = 0; i < frames; i++) {
      const r = roamCore.step(roam, pos, BOUNDS, DT, i * 16, true);
      pos = { x: r.x, y: r.y };
      peak = Math.max(peak, Math.abs(roam.vx));
    }
    return { peak, dist: pos.x - 100 };
  }
  const walk = runLocked('walk', 40, 60);
  const dash = runLocked('dash', 180, 60);
  check(
    '冲刺速度是走路的 3 倍以上',
    dash.peak > walk.peak * 3,
    `走路 ${walk.peak.toFixed(0)}px/s vs 冲刺 ${dash.peak.toFixed(0)}px/s`
  );
  check(
    '同样 1 秒，冲刺跑得更远',
    dash.dist > walk.dist * 3,
    `走路 ${walk.dist.toFixed(0)}px vs 冲刺 ${dash.dist.toFixed(0)}px`
  );
}

// ---------------------------------------------------------- 11. 喷火 / 下蹲 是原地动作
for (const key of ['breathe', 'crouch']) {
  const roam = roamCore.createRoam(lcg(37));
  roam.phaseUntil = 1e12;
  roam.state = key;
  roam.stateUntil = 1e12;
  roam.dir = 1;
  roam.speed = 120;
  roam.vx = 120; // 带着惯性进入这个动作
  let pos = { x: 500, y: BOUNDS.maxY };
  for (let i = 0; i < 60; i++) {
    const r = roamCore.step(roam, pos, BOUNDS, DT, i * 16, true);
    pos = { x: r.x, y: r.y };
  }
  check(`${key} 会刹住、不再前冲`, Math.abs(pos.x - 500) < 16, `滑行 ${(pos.x - 500).toFixed(1)}px`);
  check(`${key} 结束时速度归零`, Math.abs(roam.vx) < 2, `vx=${roam.vx.toFixed(2)}`);
}

// ---------------------------------------------------------- 12. 喷火朝空的一侧
{
  const bounds = { ...BOUNDS, faceRoom: 200 };
  const roam = roamCore.createRoam(lcg(41));
  roam.phaseUntil = 1e12;
  roam.state = 'breathe';
  roam.stateUntil = 1e12;
  roam.dir = -1;
  roam.facing = -1;
  roam.vx = 0;
  roam.justEntered = true;
  const pos = { x: BOUNDS.minX + 10, y: BOUNDS.maxY }; // 已经贴左墙
  const r = roamCore.step(roam, pos, bounds, DT, 0, true);
  check('贴左墙喷火 → 转而朝右', r.facing === 1, `facing=${r.facing} dir=${roam.dir}`);

  const roam2 = roamCore.createRoam(lcg(43));
  roam2.phaseUntil = 1e12;
  roam2.state = 'breathe';
  roam2.stateUntil = 1e12;
  roam2.dir = 1;
  roam2.facing = 1;
  roam2.vx = 0;
  roam2.justEntered = true;
  const pos2 = { x: BOUNDS.maxX - 10, y: BOUNDS.maxY };
  const r2 = roamCore.step(roam2, pos2, bounds, DT, 0, true);
  check('贴右墙喷火 → 转而朝左', r2.facing === -1, `facing=${r2.facing} dir=${roam2.dir}`);

  // 场地中间就不该乱转
  const roam3 = roamCore.createRoam(lcg(47));
  roam3.phaseUntil = 1e12;
  roam3.state = 'breathe';
  roam3.stateUntil = 1e12;
  roam3.dir = -1;
  roam3.facing = -1;
  roam3.justEntered = true;
  const r3 = roamCore.step(roam3, { x: 500, y: BOUNDS.maxY }, bounds, DT, 0, true);
  check('场地中间保持原朝向', r3.facing === -1, `facing=${r3.facing}`);
}

// ---------------------------------------------------------- 13. 冲刺不会连发
{
  const roam = roamCore.createRoam(lcg(53));
  let now = 0;
  const changes = [];
  let last = null;
  for (let i = 0; i < 14000; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, { x: 500, y: BOUNDS.maxY }, BOUNDS, DT, now, true);
    if (r.state !== last) {
      changes.push(r.state);
      last = r.state;
    }
  }
  let backToBack = 0;
  for (let i = 1; i < changes.length; i++) {
    if (changes[i] === 'dash' && changes[i - 1] === 'dash') backToBack++;
  }
  const dashCount = changes.filter((s) => s === 'dash').length;
  check('冲刺不会连着来两轮', backToBack === 0, `冲刺 ${dashCount} 次，连发 ${backToBack} 次`);
  check('冲刺确实出现过', dashCount >= 1, `冲刺 ${dashCount} 次`);
}

// ---------------------------------------------------------- 14. 乱飞：起飞 / 巡航 / 落回地面
{
  const roam = roamCore.createRoam(lcg(59));
  roam.phaseUntil = 1e12;
  roam.state = 'fly';
  roam.stateUntil = 1e12;
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  let minY = BOUNDS.maxY;
  let minX = 1e9;
  let maxX = -1e9;
  for (let i = 0; i < 480; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    minY = Math.min(minY, r.y);
    minX = Math.min(minX, r.x);
    maxX = Math.max(maxX, r.x);
  }
  check('飞起来离地够高（不是贴地滑行）', BOUNDS.maxY - minY > 200, `最高离地 ${Math.round(BOUNDS.maxY - minY)}px`);
  check('飞行全程不越界', minX >= BOUNDS.minX - 0.01 && maxX <= BOUNDS.maxX + 0.01 && minY >= BOUNDS.minY, `x ${Math.round(minX)}~${Math.round(maxX)}`);
  check('飞行后段换了方向（不是一条直线）', Math.abs(roam.facing) === 1, `facing=${roam.facing}`);
}

{
  // 飞完必须自己落回地面
  const roam = roamCore.createRoam(lcg(61));
  roam.phaseUntil = 1e12;
  roam.state = 'fly';
  roam.stateUntil = 1500;
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  let peak = BOUNDS.maxY;
  let landed = 0;
  let maxStep = 0;
  for (let i = 0; i < 400; i++) {
    now += DT * 1000;
    const prevY = pos.y;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    maxStep = Math.max(maxStep, Math.abs(r.y - prevY));
    peak = Math.min(peak, r.y);
    if (r.landed) landed++;
  }
  check('飞完会落回地面', landed >= 1 && Math.abs(pos.y - BOUNDS.maxY) < 0.01, `落地 ${landed} 次 y=${pos.y.toFixed(1)}`);
  check('是从高处掉下来的', BOUNDS.maxY - peak > 120, `最高离地 ${Math.round(BOUNDS.maxY - peak)}px`);
  check('下落过程没有瞬移（逐帧平滑）', maxStep < 40, `单帧最大位移 ${maxStep.toFixed(1)}px`);
}

{
  // 被叫停时正在天上 → 也要自己下来
  const roam = roamCore.createRoam(lcg(67));
  roam.phaseUntil = 1e12;
  roam.state = 'fly';
  roam.stateUntil = 1e12;
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  for (let i = 0; i < 120; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
  }
  const airborne = BOUNDS.maxY - pos.y > 40;
  for (let i = 0; i < 300; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, false);
    pos = { x: r.x, y: r.y };
  }
  check('暂停活动时悬在半空的龙会自己落下来', airborne && Math.abs(pos.y - BOUNDS.maxY) < 0.01, `离地 ${airborne ? '是' : '否'}，最终 y=${pos.y.toFixed(1)}`);
}

// ---------------------------------------------------------- 15. 哄睡后不动
{
  const roam = roamCore.createRoam(lcg(71));
  roam.phaseUntil = 1e12;
  roam.state = 'walk';
  roam.stateUntil = 1e12;
  roam.dir = 1;
  roam.speed = 40;
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 1e9;
  roamCore.sleepNow(roam, now);
  const x0 = pos.x;
  let moved = 0;
  for (let i = 0; i < 300; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, false);
    pos = { x: r.x, y: r.y };
    moved = Math.max(moved, Math.abs(r.x - x0));
  }
  check('哄睡后锁死在睡眠状态', roam.state === 'sleep', `state=${roam.state}`);
  check('睡着时不会自己爬起来走', moved < 1, `最大位移 ${moved.toFixed(2)}px`);

  roamCore.wake(roam, now);
  for (let i = 0; i < 240; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
  }
  check('叫醒后恢复活动', roam.state !== 'sleep', `state=${roam.state}`);
}

// ---------------------------------------------------------- 空中绕圈
{
  const roam = roamCore.createRoam(lcg(20261101));
  roam.phaseUntil = 1e9; // 别让第一次 step 就自己换动作
  roamCore.enterState(roam, 0, 'fly');
  roam.orbit = 'pending'; // 强制这一次起飞是绕圈
  roam.stateUntil = 1e9; // 别中途切走
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  const pts = [];
  for (let i = 0; i < 60 * 6; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    if (i > 60) pts.push([r.x, r.y]); // 跳过入场爬升段
  }
  const cx = roam.orbit.cx;
  const cy = roam.orbit.cy;
  const radii = pts.map(([x, y]) => Math.hypot(x - cx, y - cy));
  const rMin = Math.min(...radii);
  const rMax = Math.max(...radii);
  const rAvg = radii.reduce((a, b) => a + b, 0) / radii.length;

  let acc = 0;
  let prev = Math.atan2(pts[0][1] - cy, pts[0][0] - cx);
  for (const [x, y] of pts.slice(1)) {
    const a = Math.atan2(y - cy, x - cx);
    let d = a - prev;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    acc += d;
    prev = a;
  }
  const lowest = Math.min(...pts.map((p) => BOUNDS.maxY - p[1]));

  check('绕圈：始终踩在同一个半径上（是圆不是乱飞）', rMax - rMin < rAvg * 0.12, `半径 ${Math.round(rMin)}~${Math.round(rMax)}，目标 ${Math.round(roam.orbit.rTarget)}`);
  check('绕圈：至少转了整整一圈', Math.abs(acc) > Math.PI * 2, `累计 ${(Math.abs(acc) / Math.PI * 180).toFixed(0)}°`);
  check('绕圈：全程在空中，没有蹭到地面', lowest > 40, `最低离地 ${Math.round(lowest)}px`);
  check('绕圈：没有飞出边界', pts.every(([x, y]) => x >= BOUNDS.minX - 1 && x <= BOUNDS.maxX + 1 && y >= BOUNDS.minY - 1 && y <= BOUNDS.maxY + 1), '');
}

// ---------------------------------------------------------- 爬墙
{
  const roam = roamCore.createRoam(lcg(20261102));
  roamCore.stickWall(roam, 'left', 500, 1000);
  const WB = { minX: 0, maxX: 1000, minY: 0, maxY: 800, wall: { side: 'left', at: 100, min: 200, max: 700 } };
  let pos = { x: 100, y: 500 };
  let now = 1000;
  const states = new Set();
  let minAlong = 1e9;
  let maxAlong = -1e9;
  let offWall = 0;
  for (let i = 0; i < 60 * 40; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, WB, DT, now, true);
    pos = { x: r.x, y: r.y };
    states.add(r.state);
    minAlong = Math.min(minAlong, r.y);
    maxAlong = Math.max(maxAlong, r.y);
    if (r.x !== 100) offWall++;
  }
  check('墙上：窗口 x 永远钉在墙线上', offWall === 0, `偏离帧=${offWall}`);
  check('墙上：只出爬墙动作表（无 fly/hop/sleep）', [...states].every((s) => ['walk', 'dash', 'look', 'rest', 'crouch', 'stretchHead', 'stretchBody', 'stretchTail', 'breathe'].includes(s)), [...states].join('/'));
  check('墙上：沿墙范围被夹住', minAlong >= 200 && maxAlong <= 700, `${Math.round(minAlong)}~${Math.round(maxAlong)}`);
  check('墙上：确实会动', [...states].some((s) => s === 'walk' || s === 'dash'), '');
}

// 墙上的龙被叫停（roaming 关）就该停在原地，不会继续爬也不会掉
{
  const roam = roamCore.createRoam(lcg(20261103));
  roamCore.stickWall(roam, 'top', 400, 1000);
  const WB = { minX: 0, maxX: 1000, minY: 0, maxY: 800, wall: { side: 'top', at: 50, min: 100, max: 900 } };
  let pos = { x: 400, y: 50 };
  let now = 1000;
  for (let i = 0; i < 60; i++) {
    now += DT * 1000;
    pos = { x: roamCore.step(roam, pos, WB, DT, now, true).x, y: 50 };
  }
  const x0 = pos.x;
  for (let i = 0; i < 60 * 5; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, WB, DT, now, false);
    pos = { x: r.x, y: 50 };
  }
  check('墙上：被叫停后停住不动', Math.abs(pos.x - x0) < 1, `漂移 ${Math.abs(pos.x - x0).toFixed(2)}px`);
}

// ---------------------------------------------------------- 手动喷火：动作停住
{
  const roam = roamCore.createRoam(lcg(20261104));
  // 先走起来
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  for (let i = 0; i < 60 * 3; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
  }
  // halt：之后 750ms 里必须钉在原地
  roamCore.halt(roam, now, 750);
  const x0 = pos.x;
  let drift = 0;
  for (let i = 0; i < 45; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    drift = Math.max(drift, Math.abs(r.x - x0));
    pos = { x: r.x, y: r.y };
  }
  check('手动喷火：动作停住不漂移', drift < 1, `漂移 ${drift.toFixed(2)}px`);
  check('手动喷火：期间保持 rest', roam.state === 'rest', roam.state);
}

// ---------------------------------------------------------- 甩出去（抛体）
{
  // 1) 甩出去会飞：水平惯性带它跑一大段，翅膀姿态（fly）全程保持
  const roam = roamCore.createRoam(lcg(20261105));
  roamCore.throwFrom(roam, 900, -500, 0, 0);
  let pos = { x: 500, y: BOUNDS.maxY };
  let now = 0;
  let maxX = 500;
  let flyFrames = 0;
  let airFrames = 0;
  let landed = false;
  let landedOk = false;
  for (let i = 0; i < 60 * 6; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, BOUNDS, DT, now, true);
    pos = { x: r.x, y: r.y };
    maxX = Math.max(maxX, r.x);
    if (roam.inAir) airFrames++;
    if (r.state === 'fly') flyFrames++;
    if (r.landed && !landed) {
      landed = true;
      landedOk = !roam.thrown && roam.state === 'rest' && !roam.inAir;
    }
  }
  check('甩：水平惯性带着飞出去一大段', maxX > 800, `最远 x=${Math.round(maxX)}`);
  check('甩：空中全程翅膀姿态', flyFrames >= airFrames * 0.8, `fly=${flyFrames}/air=${airFrames} 帧`);
  check('甩：最后会落地', landed, '');
  check('甩：落地瞬间恢复站立且不再抛体', landedOk, '');

  // 2) 抛体期间不自选动作：stateUntil 被续期，不会半空切走路/喷火
  const roam2 = roamCore.createRoam(lcg(20261106));
  roamCore.throwFrom(roam2, 700, -600, 0, 0);
  let pos2 = { x: 500, y: BOUNDS.maxY };
  let now2 = 0;
  const midStates = new Set();
  for (let i = 0; i < 60 * 1.2; i++) {
    now2 += DT * 1000;
    const r = roamCore.step(roam2, pos2, BOUNDS, DT, now2, true);
    pos2 = { x: r.x, y: r.y };
    if (roam2.inAir) midStates.add(r.state);
  }
  check('甩：空中只报 fly/rest，不会切别的动作', [...midStates].every((s) => s === 'fly' || s === 'rest'), [...midStates].join('/'));

  // 3) 从半空往左甩撞左墙 → 直接吸附（canStick 边界）
  const roam3 = roamCore.createRoam(lcg(20261107));
  roamCore.throwFrom(roam3, -900, -100, 250, 0);
  let pos3 = { x: 500, y: BOUNDS.maxY - 250 };
  let now3 = 0;
  for (let i = 0; i < 60 * 4 && !roam3.wall; i++) {
    now3 += DT * 1000;
    const r = roamCore.step(roam3, pos3, { ...BOUNDS, canStick: true }, DT, now3, true);
    pos3 = { x: r.x, y: r.y };
  }
  check('甩：往左甩撞墙直接吸附', roam3.wall === 'left', `wall=${roam3.wall}`);
  check('甩：吸上墙后抛体结束', !roam3.thrown && !roam3.inAir, '');

  // 4) 从中部往上甩撞天花板 → 吸顶
  const roam4 = roamCore.createRoam(lcg(20261108));
  roamCore.throwFrom(roam4, 0, -1250, 400, 0);
  let pos4 = { x: 500, y: BOUNDS.maxY - 400 };
  let now4 = 0;
  for (let i = 0; i < 60 * 4 && !roam4.wall; i++) {
    now4 += DT * 1000;
    const r = roamCore.step(roam4, pos4, { ...BOUNDS, canStick: true }, DT, now4, true);
    pos4 = { x: r.x, y: r.y };
  }
  check('甩：往上甩撞天花板直接吸顶', roam4.wall === 'top', `wall=${roam4.wall}`);

  // 4b) 平着甩（lift0 = 0，龙本来就在地上）：第一帧就判定"落地"，thrown 立刻被清掉。
  //     撞击窗口（slamUntil）必须保证它还走得到「撞墙即吸」，否则就是先弹回来再自己扑墙
  //     —— 用户看到的就是「甩过去先愣一下才吸」。
  const roamFlat = roamCore.createRoam(lcg(20261111));
  roamCore.throwFrom(roamFlat, -900, 0, 0, 0);
  let posFlat = { x: 500, y: BOUNDS.maxY };
  let nowFlat = 0;
  let bounced = false;
  let framesFlat = 0;
  for (let i = 0; i < 60 * 3 && !roamFlat.wall; i++) {
    const prevX = posFlat.x;
    nowFlat += DT * 1000;
    const r = roamCore.step(roamFlat, posFlat, { ...BOUNDS, canStick: true }, DT, nowFlat, true);
    posFlat = { x: r.x, y: r.y };
    framesFlat++;
    if (i > 0 && posFlat.x > prevX + 1) bounced = true; // 撞边弹回去了
  }
  check('平甩（贴地）撞左墙当帧吸附', roamFlat.wall === 'left', `wall=${roamFlat.wall} 帧=${framesFlat}`);
  check('平甩：吸住之前没有弹回过', !bounced, '');
  check('平甩：吸住时龙身贴地', Math.abs(roamFlat.wallPos - BOUNDS.maxY) < 1, `wallPos=${Math.round(roamFlat.wallPos)}`);

  // 5) canStick=false（测试假边界）不吸，撞边只会弹回
  const roam5 = roamCore.createRoam(lcg(20261109));
  roamCore.throwFrom(roam5, -900, -100, 250, 0);
  let pos5 = { x: 500, y: BOUNDS.maxY - 250 };
  let now5 = 0;
  let stuck = false;
  for (let i = 0; i < 60 * 4; i++) {
    now5 += DT * 1000;
    const r = roamCore.step(roam5, pos5, BOUNDS, DT, now5, true);
    pos5 = { x: r.x, y: r.y };
    if (roam5.wall) stuck = true;
  }
  check('甩：假边界不吸墙', !stuck && roam5.thrown === false, '');

  // 6) 从半空下甩（vy>0）很快落地，不会往地底下钻
  const roam6 = roamCore.createRoam(lcg(20261110));
  roamCore.throwFrom(roam6, 300, 800, 300, 0);
  let pos6 = { x: 500, y: BOUNDS.maxY - 300 };
  let now6 = 0;
  let minY6 = 1e9;
  for (let i = 0; i < 60 * 3; i++) {
    now6 += DT * 1000;
    const r = roamCore.step(roam6, pos6, BOUNDS, DT, now6, true);
    pos6 = { x: r.x, y: r.y };
    minY6 = Math.min(minY6, r.y);
  }
  check('甩：下甩落地不钻地', pos6.y === BOUNDS.maxY && minY6 >= BOUNDS.minY, `minY=${Math.round(minY6)}`);
  // 7) 甩向墙的那帧越过墙线也必须吸附（以前会先被弹回逻辑反转速度，表现为「碰到边框会弹」）
  const roam7 = roamCore.createRoam(lcg(20261111));
  roamCore.throwFrom(roam7, -700, 0, 200, 0);
  let pos7 = { x: 8, y: BOUNDS.maxY - 200 };
  let now7 = 0;
  {
    now7 += DT * 1000;
    const r = roamCore.step(roam7, pos7, { ...BOUNDS, canStick: true }, DT, now7, true);
    pos7 = { x: r.x, y: r.y };
  }
  check('甩：越墙帧吸附（左）', roam7.wall === 'left' && roam7.thrown === false, `wall=${roam7.wall} x=${Math.round(pos7.x)}`);

  const roam8 = roamCore.createRoam(lcg(20261112));
  roamCore.throwFrom(roam8, 700, 0, 200, 0);
  let pos8 = { x: 992, y: BOUNDS.maxY - 200 };
  let now8 = 0;
  {
    now8 += DT * 1000;
    const r = roamCore.step(roam8, pos8, { ...BOUNDS, canStick: true }, DT, now8, true);
    pos8 = { x: r.x, y: r.y };
  }
  check('甩：越墙帧吸附（右）', roam8.wall === 'right' && roam8.thrown === false, `wall=${roam8.wall} x=${Math.round(pos8.x)}`);
}

// ---------------------------------------------------------- 扑墙：自己起跳扑向最近的屏幕边并吸附
{
  const roam = roamCore.createRoam(lcg(20261113));
  let now = 0;
  let pos = { x: 400, y: BOUNDS.maxY }; // 离左墙 400、右墙 600 → 应扑向左
  // 先跑一帧把相位（phaseUntil）初始化，否则 nextState 会覆盖手动设的状态
  now += DT * 1000;
  const r0 = roamCore.step(roam, pos, { ...BOUNDS, canStick: true }, DT, now, true);
  pos = { x: r0.x, y: r0.y };
  roamCore.enterState(roam, now, 'leapWall');
  let frames = 0;
  for (let i = 0; i < 60 * 3 && !roam.wall; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, pos, { ...BOUNDS, canStick: true }, DT, now, true);
    pos = { x: r.x, y: r.y };
    frames++;
  }
  check('扑墙：自己起跳吸上最近的墙（左近吸左）', roam.wall === 'left', `wall=${roam.wall} x=${Math.round(pos.x)} 帧=${frames}`);
  check('扑墙：吸附后抛体结束', !roam.inAir && !roam.thrown, '');
}

// 扑墙扑不到的冷却期：刚下墙不该立刻又扑回去
{
  const roam = roamCore.createRoam(lcg(20261114));
  let now = 0;
  roam.wallCooldownUntil = 1e12; // 锁死冷却期
  let sawLeap = false;
  for (let i = 0; i < 60 * 30; i++) {
    now += DT * 1000;
    const r = roamCore.step(roam, { x: 500, y: BOUNDS.maxY }, BOUNDS, DT, now, true);
    if (r.state === 'leapWall') sawLeap = true;
  }
  check('扑墙：冷却期内不会自己扑墙', !sawLeap, '');
}

// 扑顶：30% 概率原地蹿上天花板（轮换种子直到触发顶部分支）
{
  let stuckTop = false;
  let tries = 0;
  for (let t = 0; t < 40 && !stuckTop; t++) {
    tries++;
    const roam = roamCore.createRoam(lcg(20261115 + t));
    let now = 0;
    let pos = { x: 500, y: BOUNDS.maxY };
    now += DT * 1000;
    const r0 = roamCore.step(roam, pos, { ...BOUNDS, canStick: true }, DT, now, true);
    pos = { x: r0.x, y: r0.y };
    roamCore.enterState(roam, now, 'leapWall');
    for (let i = 0; i < 60 * 4 && !roam.wall && (roam.inAir || i < 2); i++) {
      now += DT * 1000;
      const r = roamCore.step(roam, pos, { ...BOUNDS, canStick: true }, DT, now, true);
      pos = { x: r.x, y: r.y };
    }
    if (roam.wall === 'top') stuckTop = true;
  }
  check('扑墙：偶尔扑顶并吸上天花板', stuckTop, `试了 ${tries} 个种子`);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n===== ${results.length - failed.length}/${results.length} 通过 =====`);
process.exit(failed.length ? 1 : 0);
