'use strict';

/* 离屏截图工具：仅用于开发期检查渲染效果，不参与正式运行
   用法：npx electron test/shot.js --width=320 --state=breathe --facing=-1 --wait=1200
   state=breathe 时会用「喷火撑开」后的大窗口，和主进程 applyInflation 一致
*/
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const OUT_DIR = path.join(__dirname, '..', 'build', 'shots');

function argValue(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=')[1] : fallback;
}

const DRAGON_W = Number(argValue('width', 320));
const DRAGON_H = Math.round((DRAGON_W * 428) / 1120);
const STATE = argValue('state', 'walk');
const FACING = Number(argValue('facing', -1));
const BG = argValue('bg', '#ffffff');
// 可选：模拟主进程下发的「喷火可用空间」（嘴到屏幕边的距离）
const ROOM = argValue('room', '');

// 与主进程一致：窗口尺寸恒定 —— 左右 0.72W、上方 0.62H、下方 8（喷火/伸展都不再换几何）
const SIDE = Math.round(DRAGON_W * 0.72);
const TOP = Math.round(DRAGON_H * 0.62);
const WIDTH = DRAGON_W + SIDE * 2;
const HEIGHT = DRAGON_H + TOP + 8;

app.commandLine.appendSwitch('force-device-scale-factor', '2');

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });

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

  const logs = [];
  win.webContents.on('console-message', (_e, level, message) => {
    logs.push(`[${level}] ${message}`);
  });
  win.webContents.on('preload-error', (_e, p, err) => {
    logs.push('[preload-error] ' + err.message);
  });

  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));

  await win.webContents.executeJavaScript(`
    document.body.style.background = '${BG}';
    window.__setWidth && window.__setWidth(${DRAGON_W});
    window.__forceFacing && window.__forceFacing(${FACING});
    // --room=N 模拟「嘴到屏幕边只剩 N px」：火应该收短，而不是被切掉
    window.__setFireRoom && window.__setFireRoom(${ROOM === '' ? 'Infinity' : Number(ROOM)});
  `);

  // 让它进入指定动作
  win.webContents.send('pet:motion', { facing: FACING, state: STATE, duration: 2500 });
  await new Promise((r) => setTimeout(r, 120)); // 等 IPC 到达渲染层

  const waitMs = Number(argValue('wait', 900));
  // 窗口不 show 时 rAF 几乎不跑，自己把时间轴推到目标相位
  const frames = Math.max(1, Math.round(waitMs / (1000 / 60)));
  const probe = await win.webContents.executeJavaScript(
    `(window.__devStep && window.__devStep(${frames}, undefined, true), JSON.stringify(window.__probe ? { s: window.__probe().stretch, slam: window.__probe().lastSlam, pad: window.__probe().bodyPad } : null))`
  );
  if (probe && probe !== 'null') console.log('STRETCH:', probe);
  const clip = await win.webContents.executeJavaScript('window.__clipProbe(3)');
  console.log('CLIP:', clip);
  await new Promise((r) => setTimeout(r, 60));

  const image = await win.webContents.capturePage();
  const suffix = BG === '#ffffff' ? '' : '-dark';
  const phase = argValue('wait', '900');
  const roomTag = ROOM === '' ? '' : `-room${Number(ROOM)}`;
  const target = path.join(OUT_DIR, `dragon-${DRAGON_W}-${STATE}-f${FACING}-w${phase}${roomTag}${suffix}.png`);
  fs.writeFileSync(target, image.toPNG());
  console.log('SHOT:', target, `${WIDTH}x${HEIGHT}`);

  if (logs.length) console.log('LOGS:\n' + logs.join('\n'));

  app.quit();
});
