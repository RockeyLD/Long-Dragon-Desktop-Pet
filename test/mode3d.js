'use strict';

/* 3D 模式集成测试（离屏、不弹龙）：
   - 默认 2D；切 3D 懒加载模型；动作（走/喷火/冲刺/伸展/转向/吸墙/戳）都有画面
   - 切回 2D 恢复正常
   跑法：env -u ELECTRON_RUN_AS_NODE npx electron test/mode3d.js --no-sandbox --disable-gpu
*/
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const DRAGON_W = 320;
const DRAGON_H = Math.round((DRAGON_W * 428) / 1120);
const PAD = 8;
const SIDE = Math.round(DRAGON_W * 0.72);
const TOP = Math.round(DRAGON_H * 0.62);
const WIDTH = DRAGON_W + SIDE * 2;
const HEIGHT = DRAGON_H + TOP + PAD;

const OUT_DIR = path.join(__dirname, '..', 'build', 'shots');
fs.mkdirSync(OUT_DIR, { recursive: true });

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ipcLog = [];
for (const ch of ['pet:set-ignore', 'pet:poke', 'pet:drag-start', 'pet:drag-stop', 'pet:context-menu']) {
  ipcMain.on(ch, (_e, ...args) => ipcLog.push({ ch, args }));
}
const has = (ch) => ipcLog.some((x) => x.ch === ch);
const lastOf = (ch) => {
  for (let i = ipcLog.length - 1; i >= 0; i--) if (ipcLog[i].ch === ch) return ipcLog[i];
  return null;
};

// 画面统计：非透明像素数、质心、四角/边缘最大 alpha
function analyze(image) {
  const size = image.getSize();
  const buf = image.toBitmap();
  const w = size.width;
  const h = size.height;
  let ink = 0,
    sx = 0,
    sy = 0,
    maxA = 0,
    edge = 0,
    warm = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const b = buf[i],
        g = buf[i + 1],
        r = buf[i + 2],
        al = buf[i + 3];
      if (al > 24) {
        ink++;
        sx += x;
        sy += y;
        if (al > maxA) maxA = al;
        // 橙黄火苗：红通道明显高于蓝通道
        if (r > 180 && r - b > 60) warm++;
      }
      if ((x < 3 || x >= w - 3 || y < 3 || y >= h - 3) && al > edge) edge = al;
    }
  }
  return { w, h, ink, cx: ink ? sx / ink : 0, cy: ink ? sy / ink : 0, maxA, edge, warm };
}

app.commandLine.appendSwitch('force-device-scale-factor', '2');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x: -3200,
    y: -3200,
    show: false,
    transparent: true,
    frame: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  const errors = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2 && !message.includes('Security Warning')) errors.push(`[${level}] ${message}`);
  });

  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await sleep(700);

  const js = (code) => win.webContents.executeJavaScript(code);
  const p2 = () => js('window.__probe()');
  const p3 = () => js('window.Pet3D.probe()');
  const step3 = (frames, ms) => js(`window.Pet3D.devStep(${frames}, ${ms || 1000 / 60})`);
  const mouse = (type, x, y) =>
    js(
      `window.dispatchEvent(new MouseEvent('${type}', { clientX: ${x}, clientY: ${y}, bubbles: true, button: 0 })); true;`
    );
  // 直接从画布导出 PNG：透明窗口的 capturePage 会合成白底，量不到 alpha
  async function shot(name, canvasId) {
    const cid = canvasId || 'pet3d';
    const dataUrl = await js(
      cid === 'pet'
        ? `(window.__devStep(1), document.getElementById('pet').toDataURL('image/png'))`
        : `(window.Pet3D.devStep(1), document.getElementById('pet3d').toDataURL('image/png'))`
    );
    const buf = Buffer.from(dataUrl.split(',')[1], 'base64');
    fs.writeFileSync(path.join(OUT_DIR, `3d-${name}.png`), buf);
    return analyze(nativeImage.createFromBuffer(buf));
  }
  const cfg = (patch) =>
    win.webContents.send('pet:config', Object.assign(
      {
        mode: '3d',
        dragonWidth: DRAGON_W,
        roaming: true,
        scale: 's',
        facing: -1,
        state: 'walk',
        wall: null,
        wallShift: 0,
      },
      patch
    ));
  const motion = (m) => win.webContents.send('pet:motion', m);

  // ---------------------------------------------------- 1. 默认 2D，且没有提前加载 3D
  const s0 = await p2();
  const t0 = await js('window.Pet3D ? window.Pet3D.probe() : null');
  check('默认模式是 2D', s0.mode === '2d' && t0 && t0.mode === '2d', `2d=${s0.mode} 3d=${t0 && t0.mode}`);
  check('2D 下未加载模型（懒加载）', t0 && t0.ready === false, `ready=${t0 && t0.ready}`);
  const disp0 = await js(
    `[getComputedStyle(document.getElementById('pet')).display, getComputedStyle(document.getElementById('pet3d')).display].join(',')`
  );
  check('2D 下 #pet3d 隐藏', disp0 === 'block,none' || disp0 === 'inline,none', disp0);

  // ---------------------------------------------------- 2. 切到 3D
  cfg({});
  let t1 = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    t1 = await p3();
    if (t1 && t1.ready) break;
  }
  check('切 3D 后模型加载完成', !!(t1 && t1.ready), JSON.stringify({ ready: t1 && t1.ready, running: t1 && t1.running }));
  check('3D 循环已启动', !!(t1 && t1.running), `running=${t1 && t1.running}`);
  const s1 = await p2();
  check('pet.js 已记录 3d 模式', s1.mode === '3d', `mode=${s1.mode}`);
  const disp1 = await js(
    `[getComputedStyle(document.getElementById('pet')).display, getComputedStyle(document.getElementById('pet3d')).display].join(',')`
  );
  check('3D 下只显示 #pet3d', disp1 === 'none,block', disp1);

  // walk
  await step3(40);
  const walk = await shot('walk');
  check('walk 有画面', walk.ink > 800, `ink=${walk.ink} maxA=${walk.maxA}`);
  check('walk 画面不贴边（四角透明）', walk.edge < 8, `edge=${walk.edge}`);
  const cs = await js('[innerWidth, innerHeight].join("x")');
  console.log('  canvas', cs, 'ink', walk.ink, 'centroid', Math.round(walk.cx), Math.round(walk.cy));

  // ---------------------------------------------------- 3. 命中测试 + 穿透
  // 3D 龙身比 2D 贴图矮：脚踩地面，身体中线离地约 22px（7.12 模型单位）
  const hitRes = await js(
    `(() => { const ys = []; for (let y = ${HEIGHT - PAD - 4}; y > ${HEIGHT - PAD - 80}; y -= 2) { if (window.Pet3D.hitTest(${WIDTH / 2}, y)) ys.push(y); } return ys.length ? ys[Math.floor(ys.length / 2)] : -1; })()`
  );
  const bodyPt = { x: WIDTH / 2, y: hitRes >= 0 ? hitRes : HEIGHT - PAD - 22 };
  check('3D 命中：龙身上 = true', hitRes >= 0, `at(${bodyPt.x},${bodyPt.y})`);
  const hitVoid = await js(`window.Pet3D.hitTest(2, 2) || window.Pet3D.hitTest(${WIDTH / 2}, ${PAD + 2})`);
  check('3D 命中：空白处 = false', hitVoid === false, '');
  ipcLog.length = 0;
  await mouse('mousemove', bodyPt.x, bodyPt.y);
  await sleep(80);
  const ig1 = lastOf('pet:set-ignore');
  check('3D 下鼠标到龙身 → 解除穿透', ig1 && ig1.args[0] === false, ig1 ? `set-ignore=${ig1.args[0]}` : '无 IPC');
  ipcLog.length = 0;
  await mouse('mousemove', 2, 2);
  await sleep(80);
  const ig2 = lastOf('pet:set-ignore');
  check('3D 下鼠标到空白 → 恢复穿透', ig2 && ig2.args[0] === true, ig2 ? `set-ignore=${ig2.args[0]}` : '无 IPC');

  // ---------------------------------------------------- 3b. 转身动画（真转，不瞬移；顺逆时针随机；带过冲回弹）
  // 先切到手动时间轴，防止自动循环把转身提前跑掉
  await js('window.Pet3D.devStep(1)');
  motion({ facing: 1, state: 'walk', duration: 2000 });
  await sleep(80);
  const turnRes = JSON.parse(
    await js(`(() => {
      const out = { first: 0, peak: 0, done: null, n: 0 };
      window.Pet3D.devStep(1);
      let p = window.Pet3D.probe();
      const span = p.turnTo - p.turnFrom;
      out.first = (p.yaw - p.turnFrom) / span;      // 第 1 帧走了多少
      out.peak = out.first;
      for (let i = 0; i < 40; i++) {
        window.Pet3D.devStep(1);
        p = window.Pet3D.probe();
        const f = (p.yaw - p.turnFrom) / span;
        if (p.turning && f > out.peak) out.peak = f; // 记录最大过冲（>1 = 冲过目标）
        out.n++;
        if (!p.turning) { out.done = [p.yaw, p.facing]; break; }
      }
      return JSON.stringify(out);
    })()`)
  );
  check('转身：第 1 帧只走了一小段（没有瞬移）', turnRes.first > 0.01 && turnRes.first < 0.12, `first=${turnRes.first.toFixed(4)}`);
  check('转身：冲过目标再回弹（峰值 > 1.04）', turnRes.peak > 1.04 && turnRes.peak < 1.2, `peak=${turnRes.peak.toFixed(4)}`);
  check('转身：回弹后稳稳停在朝右（yaw=0）', turnRes.done && turnRes.done[0] === 0 && turnRes.done[1] === 1, JSON.stringify(turnRes.done));
  ipcLog.length = 0;

  // 顺时针 / 逆时针都出现过；且每次起手都不跳；中途反向会原路退回不瞬移
  const dirRes = JSON.parse(
    await js(`(() => {
      const dirs = { pos: 0, neg: 0 };
      let maxJump = 0, maxRev = 0, f = window.Pet3D.probe().facing;
      for (let i = 0; i < 24; i++) {
        const y0 = window.Pet3D.probe().yaw;
        window.Pet3D.sync({ facing: -f, state: 'walk' });
        window.Pet3D.devStep(1);
        const y1 = window.Pet3D.probe().yaw;
        const d = y1 - y0;
        if (i > 0) maxJump = Math.max(maxJump, Math.abs(d));
        if (i > 0) { if (d > 0) dirs.pos++; else if (d < 0) dirs.neg++; }
        window.Pet3D.devStep(30);
        f = -f;
      }
      // 转到 6 帧时反悔 → 原路退回，验帧间不跳
      window.Pet3D.sync({ facing: -f, state: 'walk' });
      window.Pet3D.devStep(6);
      const mid = window.Pet3D.probe().yaw;
      window.Pet3D.sync({ facing: f, state: 'walk' });
      window.Pet3D.devStep(1);
      const rev = window.Pet3D.probe().yaw;
      maxRev = Math.abs(rev - mid);
      window.Pet3D.devStep(40);
      const end = window.Pet3D.probe();
      return JSON.stringify({ dirs, maxJump, maxRev, mid, rev, end: [end.yaw, end.turning, end.facing] });
    })()`)
  );
  check('转身：顺/逆时针随机（24 次里两个方向都出现）', dirRes.dirs.pos >= 4 && dirRes.dirs.neg >= 4, JSON.stringify(dirRes.dirs));
  check('转身：每次起手不瞬移（单帧位移 < 0.25 rad）', dirRes.maxJump > 0.05 && dirRes.maxJump < 0.25, `maxJump=${dirRes.maxJump.toFixed(4)}`);
  check('转身：中途反向是原路退回（不瞬移）', dirRes.maxRev < 0.25 && dirRes.end[1] === false && Math.abs(dirRes.end[0]) < 1e-6 && dirRes.end[2] === 1, `maxRev=${dirRes.maxRev.toFixed(4)} end=${JSON.stringify(dirRes.end)}`);

  // 转身中段画面：不裁边、有画面
  await js('window.Pet3D.devStep(1)');
  motion({ facing: -1, state: 'walk', duration: 2000 });
  await sleep(60);
  await js('window.Pet3D.devStep(10)');
  const midTurn = await p3();
  const midImg = await shot('turn-mid');
  check('转身中：画面不裁边', midTurn.turning === true && midImg.ink > 600 && midImg.edge < 24, `turning=${midTurn.turning} ink=${midImg.ink} edge=${midImg.edge}`);
  await step3(40);

  // ---------------------------------------------------- 4. 喷火
  motion({ facing: -1, state: 'breathe', duration: 1500 });
  await sleep(120);
  await js('window.Pet3D.devStep(1)');
  await step3(30);
  const b1 = await p3();
  check('breathe → 姿态进入喷火', b1.pose.breathe > 0.6, `breathe=${b1.pose.breathe.toFixed(2)}`);
  check('breathe → 喷出火焰粒子', b1.jets >= 15, `jets=${b1.jets} flames=${b1.flames}`);
  const fire = await shot('breathe');
  check('breathe → 画面里有火苗暖色', fire.warm > 50, `warm=${fire.warm}`);

  // 等火散
  motion({ facing: -1, state: 'rest', duration: 1500 });
  await sleep(80);
  await step3(90);
  const b2 = await p3();
  check('rest → 火收干净、姿态回落', b2.breathLeft === 0 && b2.pose.breathe < 0.2, `breathLeft=${b2.breathLeft} pose=${b2.pose.breathe.toFixed(2)}`);

  // 喷火可用空间被屏幕边挤窄 → 射程自动收短（同 2D）
  // 屏幕工作区从窗口 x=200 开始（窗口坐标），嘴在 x≈232，往左只剩 30 来像素
  win.webContents.send('pet:fire-frame', { x: 0, y: 0, ax: 200, ay: 0, aw: 900, ah: HEIGHT });
  motion({ facing: -1, state: 'breathe', duration: 1500 });
  await sleep(80);
  await js('window.Pet3D.devStep(1)');
  await step3(30);
  const clipped = await p3();
  check(
    '喷火空间被挤窄 → 按余量收射程',
    clipped.fireLimit !== Infinity && clipped.fireLimit < 40 && clipped.jets > 0,
    `limit=${clipped.fireLimit} fit=${clipped.fireFit.toFixed(2)} jets=${clipped.jets}`
  );
  motion({ facing: -1, state: 'rest', duration: 1000 });
  await sleep(60);
  win.webContents.send('pet:fire-frame', { x: 0, y: 0, ax: 0, ay: 0, aw: WIDTH, ah: HEIGHT });
  await step3(60);

  // ---------------------------------------------------- 5. 冲刺 + 残影
  motion({ facing: 1, state: 'dash', duration: 1000 });
  await sleep(80);
  await step3(24);
  const d1 = await p3();
  check('dash → 拉长姿态 + 朝右', d1.pose.dash > 0.6 && d1.facing === 1, `dash=${d1.pose.dash.toFixed(2)} facing=${d1.facing}`);
  const dash = await shot('dash');
  check('dash 有画面', dash.ink > 800, `ink=${dash.ink}`);

  // ---------------------------------------------------- 6. 伸展
  motion({ facing: 1, state: 'stretchHead', duration: 3000 });
  await sleep(80);
  await step3(18);
  const st1 = await p3();
  check('stretchHead → 动头部 + 幅度抬起', st1.stretch.part === 1 && st1.stretch.w > 0.5, JSON.stringify(st1.stretch));
  const stretch = await shot('stretch-head');
  check('stretchHead 有画面', stretch.ink > 800, `ink=${stretch.ink}`);

  // 其它状态都能切过去
  for (const st of ['look', 'hop', 'crouch', 'sleep', 'stretchBody', 'stretchTail', 'fly', 'leapWall', 'walk']) {
    motion({ facing: st === 'look' ? -1 : 1, state: st, duration: 1000 });
    await sleep(40);
    await step3(8);
    const pr = await p3();
    check(`状态 ${st} 可正常渲染`, pr.state === st, `state=${pr.state}`);
  }

  // ---------------------------------------------------- 7. 戳一下（点击 → 小火 + 压扁）
  motion({ facing: -1, state: 'walk', duration: 2000 });
  await sleep(80);
  await step3(10);
  // 波浪在动，点之前按当前帧重新扫一个命中点
  const pokeY = await js(
    `(() => { const ys = []; for (let y = ${HEIGHT - PAD - 4}; y > ${HEIGHT - PAD - 90}; y -= 2) { if (window.Pet3D.hitTest(${WIDTH / 2}, y)) ys.push(y); } return ys.length ? ys[Math.floor(ys.length / 2)] : -1; })()`
  );
  const pokePt = { x: WIDTH / 2, y: pokeY >= 0 ? pokeY : bodyPt.y };
  ipcLog.length = 0;
  await mouse('mousedown', pokePt.x, pokePt.y);
  await sleep(30);
  await mouse('mouseup', pokePt.x, pokePt.y);
  await sleep(60);
  await step3(8);
  const pk = await p3();
  check('点击 → 通知主进程戳', has('pet:poke'), has('pet:poke') ? '收到' : '未收到');
  check('点击 → 3D 冒一口小火', pk.flames > 0, `flames=${pk.flames}`);
  const pokeShot = await shot('poke');
  check('点击 → 有画面', pokeShot.ink > 500, `ink=${pokeShot.ink}`);

  // ---------------------------------------------------- 8. 吸墙（左墙：竖窗口）
  win.setBounds({ x: -3200, y: -3200, width: HEIGHT, height: WIDTH });
  await sleep(250);
  cfg({ wall: 'left', facing: 1, state: 'walk' });
  await sleep(120);
  await step3(30);
  const wl = await p3();
  check('左墙：3D 接收 wall=left', wl.wall === 'left', `wall=${wl.wall}`);
  const wallImg = await shot('wall-left');
  check('左墙有画面且不裁切', wallImg.ink > 800 && wallImg.edge < 24, `ink=${wallImg.ink} edge=${wallImg.edge}`);
  // 竖窗口：宽 = HEIGHT，高 = WIDTH；左墙脚底锚点在 (8, 高/2)，
  // 身体沿 +x（厚度 ≈ 0.26W）从墙边伸出去，长度沿 y 展开
  const wallHits = await js(
    `(() => { let n = 0; for (let dx = 12; dx <= ${PAD + 60}; dx += 3) { for (let dy = -60; dy <= 60; dy += 12) { if (window.Pet3D.hitTest(dx, ${WIDTH / 2} + dy)) n++; } } return JSON.stringify([n, window.Pet3D.hitTest(${HEIGHT - 4}, 4)]); })()`
  );
  const [wallHitN, wallVoid] = JSON.parse(wallHits);
  check('左墙：命中测试跟着旋转', wallHitN > 0 && wallVoid === false, `hits=${wallHitN} void=${wallVoid}`);

  // ---------------------------------------------------- 9. 切回 2D
  win.setBounds({ x: -3200, y: -3200, width: WIDTH, height: HEIGHT });
  await sleep(200);
  cfg({ mode: '2d', wall: null, facing: -1, state: 'walk' });
  await sleep(200);
  const back3 = await p3();
  const back2 = await p2();
  const disp2 = await js(
    `[getComputedStyle(document.getElementById('pet')).display, getComputedStyle(document.getElementById('pet3d')).display].join(',')`
  );
  check('切回 2D：3D 停、pet.js 回到 2d', back3.mode === '2d' && back3.running === false && back2.mode === '2d', `3d=${back3.mode}/${back3.running} 2d=${back2.mode}`);
  check('切回 2D：画布切回 #pet', disp2 === 'block,none', disp2);
  await js('window.__devStep && window.__devStep(10)');
  const backShot = await shot('back-2d', 'pet');
  check('切回 2D：2D 画面恢复', backShot.ink > 500, `ink=${backShot.ink}`);

  check('渲染进程无报错', errors.length === 0, errors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.pass);
  console.log(`\n===== ${results.length - failed.length}/${results.length} 通过 =====`);
  app.exit(failed.length ? 1 : 0);
});
