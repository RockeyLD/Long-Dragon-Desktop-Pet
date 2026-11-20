'use strict';
// 核对「手动喷火」（戳一下）在主进程里的行为：动作必须停住，火的账要挂对。
// 跑的是真实的 src/main.js（pokePet），不创建窗口。跑法：node test/poke.test.js
const { boot } = require('./harness-main');
const roamCore = require('../src/roam');

const G = boot();
const DT = 1 / 60;

const results = [];
const check = (name, pass, detail) => {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
};

// 假窗口：只提供 pokePet / sendFireFrame 会碰到的那几个方法
function fakeWin(x, y, w, h) {
  const sends = [];
  return {
    sends,
    getPosition: () => [x, y],
    getBounds: () => ({ x, y, width: w, height: h }),
    setPosition() {},
    setBounds() {},
    isDestroyed: () => false,
    webContents: { send: (ch, payload) => sends.push([ch, payload]) },
  };
}

function makePet(win) {
  const roam = roamCore.createRoam(() => 0.5);
  roam.state = 'walk';
  roam.dir = 1;
  roam.speed = 60;
  roam.vx = 60; // 正在走/爬
  roam.wallPos = 500;
  roam.stateUntil = 0;
  return {
    win,
    roam,
    x: 0,
    y: 0,
    fireUntil: 0,
    wallFireUntil: 0,
    fireFrameKey: null,
    wallMode: null,
  };
}

// ---------------------------------------------------------------- 地面
{
  const pet = makePet(fakeWin(100, 300, 500, 400));
  G.pokePet(pet, 1000);
  check('地面戳一下：动作被叫停（rest + 速度清零）', pet.roam.state === 'rest' && pet.roam.vx === 0, `${pet.roam.state} vx=${pet.roam.vx}`);
  check('地面戳一下：挂的是 fireUntil，不碰 wallFireUntil', pet.fireUntil > 1000 && pet.wallFireUntil === 0, `fire=${pet.fireUntil - 1000}ms wall=${pet.wallFireUntil}`);
}

// ---------------------------------------------------------------- 墙上 / 顶上
for (const wall of ['left', 'right', 'top']) {
  const pet = makePet(fakeWin(0, 20, 500, 400));
  pet.wallMode = wall;
  pet.roam.wall = wall;
  G.pokePet(pet, 2000);
  check(`墙上(${wall})戳一下：动作被叫停（rest + 速度清零）`, pet.roam.state === 'rest' && pet.roam.vx === 0, `${pet.roam.state} vx=${pet.roam.vx}`);
  check(`墙上(${wall})戳一下：挂的是 wallFireUntil，不碰 fireUntil`, pet.wallFireUntil > 2000 && pet.fireUntil === 0, `wall=${pet.wallFireUntil - 2000}ms fire=${pet.fireUntil}`);
  check(`墙上(${wall})戳一下：立刻把火的空间发给渲染层`, pet.win.sends.some(([ch]) => ch === 'pet:fire-frame'), pet.win.sends.map(([c]) => c).join(',') || '没发');

  // 叫停之后 750ms 内，龙不许沿墙再挪
  const WB = { minX: 0, maxX: 1000, minY: 0, maxY: 800, wall: { side: wall, at: 0, min: 100, max: 900 } };
  let pos = { x: 500, y: 0 };
  let now = 2000;
  pet.roam.vx = 90; // 手动塞一点速度，模拟「爬着被戳」
  pet.roam.state = 'walk';
  G.pokePet(pet, now);
  const start = pet.roam.wallPos;
  let drift = 0;
  for (let i = 0; i < 45; i++) {
    now += DT * 1000;
    const r = roamCore.step(pet.roam, pos, WB, DT, now, true);
    pos = { x: r.x, y: r.y };
    drift = Math.max(drift, Math.abs(pet.roam.wallPos - start));
  }
  check(`墙上(${wall})戳一下：之后 750ms 沿墙不漂移`, drift < 0.01, `漂移 ${drift.toFixed(3)}px`);
}

console.log(`\n===== ${results.filter(Boolean).length}/${results.length} 通过 =====`);
process.exit(results.every(Boolean) ? 0 : 1);
