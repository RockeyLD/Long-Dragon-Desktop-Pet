'use strict';

/* 通用 SVG 预览工具：把 svg 渲成 PNG，方便肉眼检查造型。
   跑法：env -u ELECTRON_RUN_AS_NODE npx electron bin/render-svg.js <in.svg> <out.png> [像素] [填充色]
   填充色为空时沿用 SVG 自己的颜色。
*/

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const SRC = path.resolve(args[0]);
const OUT = path.resolve(args[1]);
const PX = Number(args[2] || 1000);
const FILL = args[3] || '';

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('no-sandbox');
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  let svg = fs.readFileSync(SRC, 'utf8');
  if (FILL) svg = svg.replace(/fill="#[0-9a-fA-F]{3,8}"/g, `fill="${FILL}"`);

  const html = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${PX}px;height:${PX}px}
    svg{display:block;width:100%!important;height:100%!important}
  </style></head><body>${svg}</body></html>`;

  const win = new BrowserWindow({
    width: PX,
    height: PX,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
  });

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 600));
  const shot = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, shot.resize({ width: PX, height: PX, quality: 'best' }).toPNG());
  console.log('写好了:', OUT);
  app.exit(0);
});
