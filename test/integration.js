'use strict';

/* 集成测试：渲染层的布局、命中、穿透、点击、拖拽、菜单、朝向、配置。
   运动学（到处飘）由 test/roam.test.js 单独跑纯逻辑测试。
   跑法：env -u ELECTRON_RUN_AS_NODE npx electron test/integration.js --no-sandbox
*/

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

// 小号（320px）：窗口 = 320+32*2 宽，122+8*2 高
const DRAGON_W = 320;
const DRAGON_H = Math.round((DRAGON_W * 428) / 1120);
const PAD = 8;
const SIDE = 32;
const WIDTH = DRAGON_W + SIDE * 2;
const HEIGHT = DRAGON_H + PAD * 2;
const CENTER_Y = HEIGHT / 2; // 龙在窗口里垂直居中

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

const ipcLog = [];
for (const ch of ['pet:set-ignore', 'pet:drag-start', 'pet:drag-stop', 'pet:poke', 'pet:context-menu']) {
  ipcMain.on(ch, (_e, ...args) => ipcLog.push({ ch, args }));
}

function lastOf(ch) {
  for (let i = ipcLog.length - 1; i >= 0; i--) if (ipcLog[i].ch === ch) return ipcLog[i];
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.commandLine.appendSwitch('force-device-scale-factor', '2');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x: -3000,
    y: -3000,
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
    if (level >= 2 && !message.includes('Security Warning')) errors.push(message);
  });

  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await sleep(1000);

  const probe = () => win.webContents.executeJavaScript('window.__probe()');
  const mouse = (type, x, y) =>
    win.webContents.executeJavaScript(
      `window.dispatchEvent(new MouseEvent('${type}', { clientX: ${x}, clientY: ${y}, bubbles: true, button: 0 })); true;`
    );

  // ---------------------------------------------------- 1. 初始状态
  const s0 = await probe();
  check('默认体型为小号 320', s0.W === 320, `W=${s0.W} H=${s0.H}`);
  check('画布与窗口一致', s0.canvasW === WIDTH && s0.canvasH === HEIGHT, `${s0.canvasW}x${s0.canvasH}`);
  check('初始朝左（原图方向）', s0.facing === -1, `facing=${s0.facing}`);
  check(
    '龙脚贴在窗口底边（站在地上）',
    Math.abs(s0.top - (HEIGHT - PAD - DRAGON_H)) <= 0.5,
    `top=${s0.top.toFixed(1)} 期望=${HEIGHT - PAD - DRAGON_H}`
  );
  check('不再有重力/跳跃残留', s0.airborne === undefined && s0.jumpY === undefined, '');

  // ---------------------------------------------------- 2. 命中判定
  const bodyPt = { x: WIDTH / 2, y: CENTER_Y };
  ipcLog.length = 0;
  await mouse('mousemove', bodyPt.x, bodyPt.y);
  await sleep(120);
  const ignoreOnBody = lastOf('pet:set-ignore');
  check(
    '鼠标在龙身上 → 解除穿透',
    ignoreOnBody && ignoreOnBody.args[0] === false,
    ignoreOnBody ? `set-ignore=${ignoreOnBody.args[0]} @(${Math.round(bodyPt.x)},${Math.round(bodyPt.y)})` : '未收到 IPC'
  );

  ipcLog.length = 0;
  await mouse('mousemove', 2, 2);
  await sleep(120);
  const ignoreOnVoid = lastOf('pet:set-ignore');
  check(
    '鼠标在透明区 → 恢复穿透',
    ignoreOnVoid && ignoreOnVoid.args[0] === true,
    ignoreOnVoid ? `set-ignore=${ignoreOnVoid.args[0]}` : '未收到 IPC'
  );

  // ---------------------------------------------------- 3. 点击 → 窜一下 + 喷火
  ipcLog.length = 0;
  await mouse('mousedown', bodyPt.x, bodyPt.y);
  await sleep(50);
  await mouse('mouseup', bodyPt.x, bodyPt.y);
  await sleep(60);
  const sPoke = await probe();
  check('点击 → 通知主进程窜动', !!lastOf('pet:poke'), lastOf('pet:poke') ? '收到 poke' : '未收到 IPC');
  check('点击 → 喷出火', sPoke.flames > 0, `flames=${sPoke.flames}`);
  check('点击 → 弹性脉冲', sPoke.squash > 0, `squash=${sPoke.squash.toFixed(2)}`);
  check('页面上已无气泡元素', await win.webContents.executeJavaScript('document.getElementById("bubble") === null'));

  // ---------------------------------------------------- 4. 拖拽
  ipcLog.length = 0;
  await mouse('mousedown', bodyPt.x, bodyPt.y);
  await sleep(40);
  await mouse('mousemove', bodyPt.x + 30, bodyPt.y + 10);
  await sleep(60);
  check('按下并移动 → 触发拖拽', !!lastOf('pet:drag-start'), lastOf('pet:drag-start') ? '收到 drag-start' : '未触发');
  check('拖拽中标记为 dragging', (await probe()).dragging === true, '');

  await mouse('mouseup', bodyPt.x + 30, bodyPt.y + 10);
  await sleep(120);
  check('松手 → 结束拖拽', !!lastOf('pet:drag-stop') && (await probe()).dragging === false, '');

  // ---------------------------------------------------- 5. 右键菜单
  ipcLog.length = 0;
  await win.webContents.executeJavaScript(
    `window.dispatchEvent(new MouseEvent('contextmenu', { clientX: ${WIDTH / 2}, clientY: ${CENTER_Y}, bubbles: true })); true;`
  );
  await sleep(80);
  check('右键 → 请求菜单', !!lastOf('pet:context-menu'), '');

  // ---------------------------------------------------- 6. 主进程下发动作 → 转身 + 换律动
  win.webContents.send('pet:motion', { facing: 1, state: 'walk' });
  await sleep(350);
  const sTurn = await probe();
  check('收到朝右信号 → 掉头', sTurn.facing > 0.8, `facing=${sTurn.facing.toFixed(2)}`);
  check('收到动作信号 → 切换为走路', sTurn.state === 'walk', `state=${sTurn.state}`);

  win.webContents.send('pet:motion', { facing: -1, state: 'sleep' });
  await sleep(350);
  const sSleep = await probe();
  check('收到朝左信号 → 再转回来', sSleep.facing < -0.8, '');
  check('不同动作会被采纳', sSleep.state === 'sleep', `state=${sSleep.state}`);

  // ---------------------------------------------------- 6b. 落地反馈
  win.webContents.send('pet:landed');
  await sleep(60);
  check('收到落地信号 → 压一下', (await probe()).squash > 0, `squash=${(await probe()).squash.toFixed(2)}`);

  // ---------------------------------------------------- 6c. 喷火
  win.webContents.send('pet:motion', { facing: -1, state: 'breathe', duration: 1200 });
  await sleep(320);
  const sFire = await probe();
  check('喷火 → 火柱成片喷出', sFire.jets >= 15, `喷射粒子=${sFire.jets} 总计=${sFire.flames}`);
  // 火舌改成「小而密」：单颗粒子不大，靠密度连成一片，所以看总数 + 最大半径一起判断
  check(
    '喷火 → 粒子密到能连成火舌',
    sFire.jets >= 40 && sFire.flameMaxR >= 8,
    `喷射粒子=${sFire.jets} 最大半径=${sFire.flameMaxR.toFixed(1)}px`
  );
  check('喷火 → 姿态进入喷火', sFire.pose.breathe > 0.6, `breathe=${sFire.pose.breathe.toFixed(2)}`);
  check('喷火 → 动作时长已记录', Math.abs(sFire.breathTotal - 1.2) < 0.05, `total=${sFire.breathTotal.toFixed(2)}s`);

  await sleep(1700);
  const sFireEnd = await probe();
  check('喷完 → 停止吐火', sFireEnd.breathLeft === 0, `breathLeft=${sFireEnd.breathLeft}`);
  check('喷完 → 火散掉', sFireEnd.flames === 0, `flames=${sFireEnd.flames}`);

  // ---------------------------------------------------- 6d. 冲刺 / 下蹲 姿态
  win.webContents.send('pet:motion', { facing: 1, state: 'dash', duration: 1000 });
  await sleep(420);
  const sDash = await probe();
  check('冲刺 → 拉长姿态生效', sDash.pose.dash > 0.6, `dash=${sDash.pose.dash.toFixed(2)}`);
  check(
    '冲刺 → 转身朝右',
    sDash.facingTarget === 1 && sDash.facing > 0.2,
    `facing=${sDash.facing.toFixed(2)} target=${sDash.facingTarget}`
  );
  check('冲刺 → 有残影拖尾', sDash.ghost === true, `ghost=${sDash.ghost}`);

  win.webContents.send('pet:motion', { facing: 1, state: 'crouch', duration: 1000 });
  await sleep(400);
  const sCrouch = await probe();
  check('下蹲 → 压扁姿态生效', sCrouch.pose.crouch > 0.6, `crouch=${sCrouch.pose.crouch.toFixed(2)}`);
  check('下蹲 → 冲刺姿态已退出', sCrouch.pose.dash < 0.2, `dash=${sCrouch.pose.dash.toFixed(2)}`);

  win.webContents.send('pet:motion', { facing: -1, state: 'walk', duration: 3000 });
  await sleep(200);

  // ---------------------------------------------------- 7. 画面边缘不裁切
  // 贴身窗口只有 32px 余量，冲刺拉伸 / 下蹲压扁都可能顶出框外。
  async function clipBand() {
    return win.webContents.executeJavaScript('window.__clipProbe(3)');
  }
  async function stateClip(state) {
    win.webContents.send('pet:motion', { facing: 1, state, duration: 4000 });
    await sleep(500);
    return clipBand();
  }

  for (const st of ['walk', 'look', 'hop', 'rest', 'sleep', 'crouch', 'dash', 'fly']) {
    const a = await stateClip(st);
    check(`${st} 姿态没有被窗口裁到`, a < 8, `边缘最大 alpha=${a}`);
  }

  // 喷火用的是撑开后的窗口，尺寸必须和主进程 applyInflation 一致
  const FIRE_SIDE = Math.round(DRAGON_W * 1.0);
  const FIRE_TOP = Math.round(DRAGON_H * 0.62);
  win.setBounds({ x: -3000, y: -3000, width: DRAGON_W + FIRE_SIDE * 2, height: DRAGON_H + FIRE_TOP + 8 });
  await sleep(400);
  const sBig = await probe();
  check(
    '撑开后画布跟着窗口变大',
    sBig.canvasW === DRAGON_W + FIRE_SIDE * 2 && sBig.canvasH === DRAGON_H + FIRE_TOP + 8,
    `${sBig.canvasW}x${sBig.canvasH}`
  );
  check(
    '撑开后龙脚仍贴窗口底边',
    Math.abs(sBig.top - (DRAGON_H + FIRE_TOP + 8 - PAD - DRAGON_H)) <= 0.5,
    `top=${sBig.top.toFixed(1)}`
  );
  win.webContents.send('pet:motion', { facing: 1, state: 'breathe', duration: 4000 });
  await sleep(700);
  const fireClip = await clipBand();
  // 边距按 1.0W 给之后，火柱末端离窗口边还有 30px 以上，边缘应该是干净的 0
  check('喷火在撑开的窗口里不被裁切', fireClip < 8, `边缘最大 alpha=${fireClip}`);

  win.setBounds({ x: -3000, y: -3000, width: WIDTH, height: HEIGHT });
  await sleep(300);

  // ---------------------------------------------------- 7. 配置下发
  win.webContents.send('pet:config', { dragonWidth: 260, roaming: false, scale: 'xs', facing: -1 });
  await sleep(200);
  const sCfg = await probe();
  check('切到很小号 260', sCfg.W === 260, `W=${sCfg.W} H=${sCfg.H}`);
  check('关闭飘行后标记为不游走', sCfg.roaming === false, '');
  check(
    '变小后龙脚仍贴窗口底边',
    Math.abs(sCfg.top - (HEIGHT - PAD - sCfg.H)) <= 0.5,
    `top=${sCfg.top.toFixed(1)} H=${sCfg.H}`
  );
  check('关闭活动后不再保持走路律动', sCfg.state === 'rest', `state=${sCfg.state}`);

  // ---------------------------------------------------- 11. 伸展动作不越界
  // 伸展要把头/身子/尾巴抬到普通边距之外，主进程会把上边距撑到 0.34H
  const STRETCH_TOP = Math.round(DRAGON_H * 0.34);
  const STRETCH_H = DRAGON_H + STRETCH_TOP + PAD;
  win.webContents.send('pet:config', { dragonWidth: DRAGON_W, roaming: false, scale: 's', facing: -1 });
  win.setSize(WIDTH, STRETCH_H);
  await sleep(300);

  for (const st of ['stretchHead', 'stretchBody', 'stretchTail']) {
    win.webContents.send('pet:motion', { facing: 1, state: st, duration: 4000 });
    await sleep(120);
    // 自己推进时间轴，精确落在「抬到最高」和「砸到底」两个相位
    const up = await win.webContents.executeJavaScript(
      '(window.__devStep(19, 1000 / 60, true), window.__clipProbe(3))'
    );
    const down = await win.webContents.executeJavaScript('(window.__devStep(10), window.__clipProbe(3))');
    check(`${st} 抬到最高时不被窗口裁到`, up < 8, `边缘最大 alpha=${up}`);
    check(`${st} 砸到底时不被窗口裁到`, down < 8, `边缘最大 alpha=${down}`);
  }
  await win.webContents.executeJavaScript('window.__devResume && window.__devResume(), 1');

  check('渲染进程无报错', errors.length === 0, errors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.pass);
  console.log(`\n===== ${results.length - failed.length}/${results.length} 通过 =====`);
  app.exit(failed.length ? 1 : 0);
});
