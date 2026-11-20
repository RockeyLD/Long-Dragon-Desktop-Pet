'use strict';
// 核对：跑 src/main.js 里真实的 wallFrame / wallMetrics，
// 验证「吸墙时龙身沿墙坐标 == 松手时的龙身坐标」。不创建任何窗口。
const { boot, AREA } = require('./harness-main');

const G = boot();
const results = [];
const check = (name, pass, detail) => {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
};

const pet = (winX, winY) => ({
  win: { getPosition: () => [winX, winY], isDestroyed: () => false, setBounds() {} },
});

for (const scale of ['s', 'm', 'l']) {
  G.state.scale = scale;
  G.state.sleepy = false;
  const m = G.metrics();
  const wm = G.wallMetrics('left');
  const wmT = G.wallMetrics('top');
  const tag = `[${scale} W=${m.w}]`;

  // 地面窗口：龙身 (bodyX, bodyY) → 窗口 (bodyX - side, bodyY - top)
  const bodyX = 60; // 距左墙 60px
  const bodyY = 380; // 龙身沿墙起点
  const p = pet(bodyX - m.side, bodyY - m.top);

  // 左墙：沿墙坐标应原样落在 bodyY（允许 ±1 取整）
  const f = G.wallFrame(p, 'left', bodyY);
  const leftBodyStart = f.winY + wm.along;
  check(`${tag} 左墙：龙身沿墙起点 == 松手时`, Math.abs(leftBodyStart - bodyY) <= 1, `${leftBodyStart} vs ${bodyY}（旧逻辑差 ${wm.along - m.top}px）`);
  check(`${tag} 左墙：贴墙侧钉死在屏幕边`, f.winX === AREA.x, `winX=${f.winX}`);

  // 顶墙：横向
  const topBodyX = 500;
  const pt = pet(topBodyX - m.side, 20 - m.top);
  const ft = G.wallFrame(pt, 'top', topBodyX);
  check(`${tag} 顶墙：龙身沿墙起点 == 松手时`, Math.abs(ft.winX + wmT.along - topBodyX) <= 1, `${ft.winX + wmT.along} vs ${topBodyX}（旧逻辑差 ${wmT.along - m.side}px）`);
  check(`${tag} 顶墙：脚贴屏幕顶`, ft.winY === AREA.y, `winY=${ft.winY}`);

  // 极端：吸到最底下 / 最右边，龙身不能被夹出屏幕
  const fb = G.wallFrame(p, 'left', AREA.y + AREA.height + 500);
  const bodyEnd = fb.winY + wm.along + wm.w;
  check(`${tag} 左墙底端：龙身不越出工作区`, bodyEnd <= AREA.y + AREA.height && bodyEnd > AREA.y + AREA.height - 1, `bodyEnd=${bodyEnd}`);
  const fr = G.wallFrame(p, 'top', AREA.x + AREA.width + 500);
  const bodyRight = fr.winX + wmT.along + wmT.w;
  check(`${tag} 顶墙右端：龙身不越出工作区`, bodyRight <= AREA.x + AREA.width, `bodyRight=${bodyRight}`);
}

console.log(`\n===== ${results.filter(Boolean).length}/${results.length} 通过 =====`);
process.exit(results.every(Boolean) ? 0 : 1);
