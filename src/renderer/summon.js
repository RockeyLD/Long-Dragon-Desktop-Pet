'use strict';

const titleEl = document.getElementById('title');
const hint = document.getElementById('hint');
const unitEl = document.getElementById('unit');
const minus = document.getElementById('minus');
const plus = document.getElementById('plus');
const ok = document.getElementById('ok');
const cancel = document.getElementById('cancel');
const input = document.getElementById('n');

// 中英文案。HTML 里默认写的是英文（默认语言），中文由 applyLang 覆盖
const TEXT = {
  en: {
    title: 'Summon / Send Away',
    hint: (n, m) => `${n} on screen · max ${m}`,
    unit: '',
    minus: 'Fewer',
    plus: 'More',
    cancel: 'Cancel',
    ok: (v) => (v > 0 ? `Summon ${v}` : v < 0 ? `Send away ${-v}` : 'Summon'),
  },
  zh: {
    title: '召唤 / 送走龙',
    hint: (n, m) => `现在 ${n} 条 · 上限 ${m} 条`,
    unit: '条',
    minus: '减少',
    plus: '增加',
    cancel: '取消',
    ok: (v) => (v > 0 ? `召唤 ${v} 条` : v < 0 ? `送走 ${-v} 条` : '召唤'),
  },
};

let lang = 'en';
let room = 7; // 还能召唤几条（由主进程告知）
let count = 1; // 现在场上有几条

function t(key, ...args) {
  return TEXT[lang][key](...args);
}

function applyLang() {
  document.title = lang === 'zh' ? '再召唤几条龙' : 'Dragons';
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  titleEl.textContent = t('title');
  unitEl.textContent = t('unit');
  minus.setAttribute('aria-label', t('minus'));
  plus.setAttribute('aria-label', t('plus'));
  cancel.textContent = t('cancel');
  refresh();
}

// 正数 = 召唤，负数 = 送走（负数就是「删龙」的入口）
function min() {
  return -count;
}
function max() {
  return room;
}

function clamp(n) {
  const v = Math.round(Number(n) || 0);
  return Math.max(min(), Math.min(max(), v));
}

function refresh() {
  const v = clamp(input.value);
  input.min = String(min());
  input.max = String(max());
  minus.disabled = v <= min();
  plus.disabled = v >= max();
  ok.disabled = v === 0;
  ok.textContent = t('ok', v);
  return v;
}

function setValue(v) {
  input.value = String(clamp(v));
  refresh();
}

function submit() {
  const v = refresh();
  if (!v) return;
  window.summonAPI.submit(v);
}

minus.addEventListener('click', () => setValue(Number(input.value) - 1));
plus.addEventListener('click', () => setValue(Number(input.value) + 1));
input.addEventListener('input', refresh);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') submit();
  if (e.key === 'Escape') window.summonAPI.cancel();
  if (e.key === 'ArrowUp') setValue(Number(input.value) + 1);
  if (e.key === 'ArrowDown') setValue(Number(input.value) - 1);
});
ok.addEventListener('click', submit);
cancel.addEventListener('click', () => window.summonAPI.cancel());
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.summonAPI.cancel();
});

window.summonAPI.onInfo((info) => {
  room = Math.max(0, info.room);
  count = Math.max(0, info.count);
  const newLang = info.lang === 'zh' ? 'zh' : 'en';
  if (newLang !== lang) {
    lang = newLang;
    applyLang();
  }
  hint.textContent = t('hint', count, info.max);
  setValue(clamp(Number(input.value) || 1));
});

window.summonAPI.ready();
applyLang();
input.focus();
input.select();
