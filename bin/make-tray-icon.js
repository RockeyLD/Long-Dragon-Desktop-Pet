'use strict';

/* 把矢量图标（SVG）渲染成 macOS 菜单栏模板图标。
   跑法：env -u ELECTRON_RUN_AS_NODE npx electron bin/make-tray-icon.js <某个.svg> --no-sandbox
   产出：assets/trayTemplate.png（22px）+ assets/trayTemplate@2x.png（44px）
   模板图的规则：只管 alpha，颜色一律抹成纯黑，系统会用 alpha 反色。
*/

const { app, BrowserWindow, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const SRC = process.argv.find((a) => a.endsWith('.svg')) || path.join(__dirname, '..', 'assets', 'tray-src.svg');
const OUT_DIR = path.join(__dirname, '..', 'assets');
const RENDER = 200; // 先渲大一点，再缩，边缘才干净

app.commandLine.appendSwitch('force-device-scale-factor', '1');

// 找 alpha 的包围盒（bitmap 是 BGRA）
function alphaBox(bitmap, w, h) {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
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

// 只留 alpha，RGB 全抹黑
function blacken(image) {
  const size = image.getSize();
  const buf = image.getBitmap();
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = 0;
    buf[i + 1] = 0;
    buf[i + 2] = 0;
  }
  return nativeImage.createFromBitmap(buf, { width: size.width, height: size.height });
}

app.whenReady().then(async () => {
  const svg = fs.readFileSync(SRC, 'utf8');
  const html = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${RENDER}px;height:${RENDER}px}
    svg{display:block;width:100%!important;height:100%!important}
  </style></head><body>${svg}</body></html>`;

  const win = new BrowserWindow({
    width: RENDER,
    height: RENDER,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: false },
  });

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 500));

  const shot = await win.webContents.capturePage();
  const size = shot.getSize();
  const box = alphaBox(shot.getBitmap(), size.width, size.height);
  if (!box) {
    console.error('没抓到任何图形，SVG 可能没渲染出来');
    app.exit(1);
    return;
  }

  // 图标只取龙头那一截：整条龙在 18px 里会糊成一个长条，看不出是龙
  const KEEP = 0.62; // 取内容宽度的左边 62%
  const keepW = Math.max(1, Math.round((box.maxX - box.minX + 1) * KEEP));
  const focus = { minX: box.minX, maxX: box.minX + keepW - 1, minY: box.minY, maxY: box.maxY };

  // 正方形裁剪，图本身不居中时也不会被拉变形
  const bw = focus.maxX - focus.minX + 1;
  const bh = focus.maxY - focus.minY + 1;
  const side = Math.max(bw, bh);
  const cx = focus.minX + bw / 2;
  const cy = focus.minY + bh / 2;
  const cropW = Math.min(side, size.width);
  const cropH = Math.min(side, size.height);
  const crop = shot.crop({
    x: Math.round(Math.max(0, Math.min(size.width - cropW, cx - cropW / 2))),
    y: Math.round(Math.max(0, Math.min(size.height - cropH, cy - cropH / 2))),
    width: Math.round(cropW),
    height: Math.round(cropH),
  });

  // 菜单栏里留 2px 呼吸空间：内容 18（@1x）/ 40（@2x）
  const pad = 2;

  // 用离屏页面把缩放后的图标居中贴到透明底上（nativeImage 没有合成 API）
  const compose = async (innerImage, px, file) => {
    const dataUrl = innerImage.toDataURL();
    const page = `<!doctype html><html><head><style>
      html,body{margin:0;background:transparent;width:${px}px;height:${px}px;overflow:hidden}
      img{position:absolute;left:${pad}px;top:${pad}px;width:${px - pad * 2}px;height:${px - pad * 2}px}
    </style></head><body><img src="${dataUrl}"></body></html>`;
    const w = new BrowserWindow({
      width: px,
      height: px,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      backgroundColor: '#00000000',
    });
    await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
    await new Promise((r) => setTimeout(r, 250));
    const shot2 = await w.webContents.capturePage();
    w.destroy();
    // 强制落到目标像素尺寸：Retina 下 capturePage 会返回 2 倍图
    const fixed = shot2.resize({ width: px, height: px, quality: 'best' });
    const buf = blacken(fixed).toPNG();
    fs.writeFileSync(file, buf);
    return buf.length;
  };

  const a = blacken(crop.resize({ width: 22 - pad * 2, height: 22 - pad * 2, quality: 'best' }));
  const b = blacken(crop.resize({ width: 44 - pad * 2, height: 44 - pad * 2, quality: 'best' }));

  const n1 = await compose(a, 22, path.join(OUT_DIR, 'trayTemplate.png'));
  const n2 = await compose(b, 44, path.join(OUT_DIR, 'trayTemplate@2x.png'));

  console.log(`ICON: 内容区 ${bw}x${bh}（渲染 ${size.width}px）`);
  console.log(`ICON: trayTemplate.png ${n1}B / trayTemplate@2x.png ${n2}B`);
  app.exit(0);
});
