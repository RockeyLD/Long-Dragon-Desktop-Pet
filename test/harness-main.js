'use strict';
// 共用脚手架：把真实的 src/main.js 跑进 vm，桩掉 electron / electron-updater。
// 不创建任何 BrowserWindow，也不会启动主循环 —— 不会弹出龙，可以在玩游戏时跑。
// 只暴露主进程里能做纯计算的函数（几何、动作），给 wall-geom / poke 这些测试用。
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const AREA = { x: 0, y: 25, width: 1440, height: 875 }; // 带菜单栏的典型工作区
const SRC = path.join(__dirname, '..', 'src', 'main.js');

const EXPOSE = [
  'wallFrame',
  'wallMetrics',
  'metrics',
  'dragonWidth',
  'floorCoordsFromWall',
  'pokePet',
  'state',
];

function boot() {
  const app = {
    getPath: () => '/tmp',
    on() {},
    whenReady: () => ({ then() {} }),
    commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true,
    quit() {},
    setLoginItemSettings() {},
    getLoginItemSettings: () => ({}),
    dock: { setIcon() {} },
    getName: () => 'x',
  };
  const fakeTray = () => ({ setToolTip() {}, setContextMenu() {}, on() {}, destroy() {}, setImage() {} });
  const electron = {
    app,
    BrowserWindow: function () {},
    ipcMain: { on() {}, handle() {} },
    screen: {
      getAllDisplays: () => [{ workArea: AREA, bounds: AREA, scaleFactor: 2 }],
      getPrimaryDisplay: () => ({ workArea: AREA, bounds: AREA, scaleFactor: 2 }),
      getDisplayNearestPoint: () => ({ workArea: AREA, bounds: AREA, scaleFactor: 2 }),
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      on() {},
    },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    Tray: function () {
      return fakeTray();
    },
    nativeImage: { createFromPath: () => ({ setTemplateImage() {}, isEmpty: () => false }) },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    shell: { openExternal() {} },
  };

  const src = fs.readFileSync(SRC, 'utf8');
  const tail = `;globalThis.__g = { ${EXPOSE.join(', ')} };`;
  const ctx = {
    require: (m) => {
      if (m === 'electron') return electron;
      if (m === 'electron-updater') {
        return {
          autoUpdater: {
            on() {},
            checkForUpdates: async () => ({}),
            autoDownload: false,
            autoInstallOnAppQuit: false,
            logger: null,
            setFeedURL() {},
          },
        };
      }
      return require(m.startsWith('.') ? path.join(SRC, '..', m) : m);
    },
    module: { exports: {} },
    exports: {},
    console,
    process,
    __dirname: path.dirname(SRC),
    __filename: SRC,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src + tail, ctx);
  return ctx.__g;
}

module.exports = { boot, AREA };
