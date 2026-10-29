'use strict';

/* 导出纯黑剪影（就是把 SVG 的所有路径填黑），给用户单独用。
   跑法：env -u ELECTRON_RUN_AS_NODE npx electron bin/export-silhouette.js [svg路径]
   产出：build/silhouette-1024.png（紧凑，宽 1024）、build/silhouette-square-1024.png（1024 方形居中）
*/

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const plain = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const ROOT = path.join(__dirname, '..');
const SRC = path.resolve(plain[0] || path.join(ROOT, 'assets', 'tray-src.svg'));
const OUT_DIR = path.join(ROOT, 'build');
const RENDER = 1400;

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('no-sandbox');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

function alphaBox(bitmap, w, h) {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (bitmap[(y * w + x) * 4 + 3] > 12) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { minX, minY, maxX, maxY };
}

async function shoot(html, w, h) {
  const tmpFile = path.join(OUT_DIR, '.sil-stage.html');
  fs.writeFileSync(tmpFile, html);
  const win = new BrowserWindow({
    width: w,
    height: h,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
  });
  await win.loadFile(tmpFile);
  await new Promise((r) => setTimeout(r, 500));
  const shot = await win.webContents.capturePage();
  win.destroy();
  return shot;
}

app.whenReady().then(async () => {
  const svg = fs.readFileSync(SRC, 'utf8');

  const probeHtml = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${RENDER}px;height:${RENDER}px}
    svg{display:block;width:100%!important;height:100%!important}
    svg path{fill:#000!important}
  </style></head><body>${svg}</body></html>`;
  const probe = await shoot(probeHtml, RENDER, RENDER);
  const s = probe.getSize();
  const box = alphaBox(probe.getBitmap(), s.width, s.height);
  if (!box) {
    console.error('SVG 没渲染出内容');
    app.exit(1);
    return;
  }
  const nx0 = box.minX / s.width;
  const ny0 = box.minY / s.height;
  const nw = (box.maxX - box.minX + 1) / s.width;
  const nh = (box.maxY - box.minY + 1) / s.height;

  const make = async (W, H, fit) => {
    const D = fit === 'tight' ? W / nw : Math.min(W / nw, H / nh);
    const left = fit === 'tight' ? -nx0 * D : (W - nw * D) / 2 - nx0 * D;
    const top = fit === 'tight' ? -ny0 * D : (H - nh * D) / 2 - ny0 * D;
    const html = `<!doctype html><html><head><style>
      html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${W}px;height:${H}px}
      .inner{position:absolute;width:${D}px;height:${D}px;left:${left.toFixed(1)}px;top:${top.toFixed(1)}px}
      .inner svg{width:100%!important;height:100%!important;display:block}
      .inner svg path{fill:#000!important;stroke:none}
    </style></head><body><div class="inner">${svg}</div></body></html>`;
    return shoot(html, W, H);
  };

  const h = Math.round((1024 * nh) / nw);
  fs.writeFileSync(path.join(OUT_DIR, 'silhouette-1024.png'), (await make(1024, h, 'tight')).toPNG());
  fs.writeFileSync(path.join(OUT_DIR, 'silhouette-square-1024.png'), (await make(1024, 1024, 'square')).toPNG());
  fs.rmSync(path.join(OUT_DIR, '.sil-stage.html'), { force: true });
  console.log(`剪影导出完成：1024x${h} 紧凑版 + 1024 方形版`);
  app.exit(0);
});
