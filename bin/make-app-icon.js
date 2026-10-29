'use strict';

/* 生成 macOS App 图标（icon.icns 的源头）。
   跑法：env -u ELECTRON_RUN_AS_NODE npx electron bin/make-app-icon.js [svg路径] [--shadow=1] [--no-icns]
   产出：build/icon-1024.png、build/icon.iconset/*、build/icon.icns

   造型来自指定 SVG；配色沿用原图标：底板 #F0FBFF，龙身 #2BD4FF。
   阴影是参考 Dragon Art Colored.png 的硬投影（纯黑、向右下错位、不模糊），
   做法是把同一份剪影复制一层填黑垫在底下。
*/

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith('--'));
const plain = argv.filter((a) => !a.startsWith('--'));
const getFlag = (name, dflt) => {
  const hit = flags.find((f) => f.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : dflt;
};

const ROOT = path.join(__dirname, '..');
const SRC = path.resolve(plain[0] || path.join(ROOT, 'assets', 'tray-src.svg'));
const OUT_PNG = path.join(ROOT, 'build', 'icon-1024.png');
const ICONSET = path.join(ROOT, 'build', 'icon.iconset');
const OUT_ICNS = path.join(ROOT, 'build', 'icon.icns');
const SHOTS = path.join(ROOT, 'build', 'shots');

const SIZE = 1024;
const PLATE = 900; // 底板边长
const PLATE_R = 200; // 底板圆角
const DRAGON_W = 820; // 龙身目标宽度
const SHADOW = getFlag('shadow', '1') !== '0';
const SHADOW_DX = Number(getFlag('sdx', 0)); // 投影错位（1024 坐标系像素）
const SHADOW_DY = Number(getFlag('sdy', 8));
const V_SHIFT = Number(getFlag('vshift', -5)); // 黑色只往下长，整体上抬一点视觉才居中
// 阴影层用形态学闭运算（先膨胀再腐蚀）把各块之间的镂空缝隙糊成连成一片的剪影，
// 又不会像单纯描边那样把胡须这类细线加粗。
const GAP_FILL = Number(getFlag('gap', 0));

const PLATE_COLOR = '#F0FBFF';
const DRAGON_COLOR = '#2BD4FF';
const SHADOW_COLOR = '#000000';

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('no-sandbox');
app.disableHardwareAcceleration();
// 离屏窗口关一个开一个，默认会在全部关闭时退出进程 —— 这里按住不放
app.on('window-all-closed', () => {});

const RENDER = 1400;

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

async function shoot(html, px, w, h) {
  const tmpFile = path.join(ROOT, 'build', '.icon-stage.html');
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
  await new Promise((r) => setTimeout(r, 600));
  const shot = await win.webContents.capturePage();
  win.destroy();
  return shot.resize({ width: px, height: px, quality: 'best' });
}

app.whenReady().then(async () => {
  const svgRaw = fs.readFileSync(SRC, 'utf8');

  // 1) 先渲染一次拿到内容的实际包围盒（相对 viewBox 的 0~1）
  const probeHtml = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${RENDER}px;height:${RENDER}px}
    svg{display:block;width:100%!important;height:100%!important}
  </style></head><body>${svgRaw}</body></html>`;
  const probe = await shoot(probeHtml, RENDER, RENDER, RENDER);
  const s = probe.getSize();
  const box = alphaBox(probe.getBitmap(), s.width, s.height);
  if (!box) {
    console.error('SVG 没渲染出任何内容');
    app.exit(1);
    return;
  }
  const nx0 = box.minX / s.width;
  const ny0 = box.minY / s.height;
  const nw = (box.maxX - box.minX + 1) / s.width;
  const nh = (box.maxY - box.minY + 1) / s.height;

  const D = DRAGON_W / nw; // 内容显示宽度 DRAGON_W 时对应整张 SVG 的边长
  const contentH = D * nh;
  const innerTop = (SIZE - contentH) / 2 - ny0 * D + V_SHIFT;
  const innerLeft = (SIZE - DRAGON_W) / 2 - nx0 * D;

  const layer = (cls, color, extra) =>
    `<div class="inner ${cls}" style="${extra}">${svgRaw}</div>`;

  // 2) 合成最终图标：底板 + 黑色硬投影层 + 青色本体层
  const html = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${SIZE}px;height:${SIZE}px}
    .plate{position:absolute;left:${(SIZE - PLATE) / 2}px;top:${(SIZE - PLATE) / 2}px;width:${PLATE}px;height:${PLATE}px;
      border-radius:${PLATE_R}px;background:${PLATE_COLOR}}
    .inner{position:absolute;width:${D}px;height:${D}px;left:${innerLeft.toFixed(1)}px;top:${innerTop.toFixed(1)}px}
    .inner svg{width:100%!important;height:100%!important;display:block}
    .inner svg path{stroke:none}
    ${GAP_FILL > 0 ? '.shadow{filter:url(#gapfill)}' : ''}
    .shadow svg path{fill:${SHADOW_COLOR}}
    .art svg path{fill:${DRAGON_COLOR}}
  </style></head><body>
    <svg width="0" height="0" style="position:absolute">
      <defs>
        <filter id="gapfill" x="-25%" y="-25%" width="150%" height="150%">
          <feMorphology in="SourceGraphic" operator="dilate" radius="${Math.max(1, GAP_FILL)}" result="d" />
          <feMorphology in="d" operator="erode" radius="${Math.max(1, GAP_FILL)}" />
        </filter>
      </defs>
    </svg>
    <div class="plate"></div>
    ${SHADOW ? layer('shadow', SHADOW_COLOR, `transform:translate(${SHADOW_DX}px,${SHADOW_DY}px)`) : ''}
    ${layer('art', DRAGON_COLOR, '')}
  </body></html>`;

  const img = await shoot(html, SIZE, SIZE, SIZE);
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(OUT_PNG, img.toPNG());
  fs.copyFileSync(OUT_PNG, path.join(SHOTS, 'icon-preview.png'));
  console.log(`icon-1024.png 已更新（内容 ${Math.round(nw * 1350)}x${Math.round(nh * 1350)} 用户单位）`);

  // 3) 切 iconset + 打包 icns
  if (!flags.includes('--no-icns')) {
    fs.rmSync(ICONSET, { recursive: true, force: true });
    fs.mkdirSync(ICONSET, { recursive: true });
    const jobs = [
      [16, 'icon_16x16.png'],
      [32, 'icon_16x16@2x.png'],
      [32, 'icon_32x32.png'],
      [64, 'icon_32x32@2x.png'],
      [128, 'icon_128x128.png'],
      [256, 'icon_128x128@2x.png'],
      [256, 'icon_256x256.png'],
      [512, 'icon_256x256@2x.png'],
      [512, 'icon_512x512.png'],
      [1024, 'icon_512x512@2x.png'],
    ];
    for (const [px, name] of jobs) {
      execFileSync('sips', ['-z', String(px), String(px), OUT_PNG, '--out', path.join(ICONSET, name)], {
        stdio: 'ignore',
      });
    }
    execFileSync('iconutil', ['-c', 'icns', ICONSET, '-o', OUT_ICNS], { stdio: 'inherit' });
    console.log(`icon.icns 已更新 (${(fs.statSync(OUT_ICNS).size / 1024).toFixed(0)} KB)`);
  }

  app.exit(0);
});
