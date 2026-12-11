'use strict';

/* ---------- storage (IndexedDB, stays on this device) ---------- */
const DB_NAME = 'idea-inbox', STORE = 'ideas';
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out && out.result);
    t.onerror = () => reject(t.error);
  });
}
const store = {
  all: () => tx('readonly', s => s.getAll()),
  put: idea => tx('readwrite', s => s.put(idea)),
  del: id => tx('readwrite', s => s.delete(id)),
};

/* ---------- settings ---------- */
const settings = Object.assign({ resurfaceDays: 3, sort: 'date' },
  JSON.parse(localStorage.getItem('idea-inbox-settings') || '{}'));
const saveSettings = () => localStorage.setItem('idea-inbox-settings', JSON.stringify(settings));

/* ---------- date helpers ---------- */
const DAY = 86400000;
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const todayISO = () => iso(startOfToday());
function prettyDue(dueISO) {
  const t = startOfToday();
  const [y, m, d] = dueISO.split('-').map(Number);
  const diff = Math.round((new Date(y, m - 1, d) - t) / DAY);
  if (diff < 0) return { label: diff === -1 ? 'Due yesterday' : `Overdue ${-diff} days`, overdue: true };
  if (diff === 0) return { label: 'Due today' };
  if (diff === 1) return { label: 'Due tomorrow' };
  const dt = new Date(y, m - 1, d);
  return { label: 'Due ' + dt.toLocaleDateString(undefined, diff < 7 ? { weekday: 'long' } : { month: 'short', day: 'numeric' }) };
}
function prettyAge(ms) {
  const days = Math.round((startOfToday() - new Date(ms).setHours(0, 0, 0, 0)) / DAY);
  if (days <= 0) return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/* ---------- smart parsing of typed / spoken text ---------- */
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
function guessDue(text) {
  const s = text.toLowerCase(), t = startOfToday();
  if (/\b(today|tonight|this evening|this afternoon)\b/.test(s)) return iso(t);
  if (/\btomorrow\b/.test(s)) return iso(addDays(t, 1));
  let m = s.match(/\bin (\d+|a|one|two|three|four|five|six|seven) (day|days|week|weeks)\b/);
  if (m) {
    const words = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
    const n = words[m[1]] || parseInt(m[1], 10);
    return iso(addDays(t, m[2].startsWith('week') ? n * 7 : n));
  }
  if (/\bnext week\b/.test(s)) return iso(addDays(t, ((8 - t.getDay()) % 7) || 7));
  if (/\b(this weekend|weekend)\b/.test(s)) return iso(addDays(t, (6 - t.getDay() + 7) % 7));
  m = s.match(/\b(sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(day)?\b/);
  if (m && (m[2] || /\b(on|by|this|next|until|before)\s+\w+$/.test(s.slice(0, m.index + m[0].length)))) {
    const idx = WEEKDAYS.findIndex(w => w.startsWith(m[1].slice(0, 3)));
    let ahead = (idx - t.getDay() + 7) % 7 || 7;
    if (/\bnext\s+$/.test(s.slice(0, m.index)) && ahead < 7) ahead += 7;
    return iso(addDays(t, ahead));
  }
  m = s.match(/\b(\d{1,2})\/(\d{1,2})\b/);
  if (m) {
    const mo = +m[1], da = +m[2];
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      let d = new Date(t.getFullYear(), mo - 1, da);
      if (d < t) d = new Date(t.getFullYear() + 1, mo - 1, da);
      return iso(d);
    }
  }
  return null;
}
function guessPriority(text) {
  const s = text.toLowerCase();
  if (/!|\b(urgent|asap|important|critical|high priority|must|deadline)\b/.test(s)) return 3;
  if (/\b(someday|maybe|eventually|low priority|no rush|when i have time)\b/.test(s)) return 1;
  return null;
}

/* ---------- state ---------- */
let ideas = [];
let view = 'focus';
let openId = null;          // which card is expanded
let pickedPriority = null;  // null = let the app guess
let pendingPhoto = null;

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/* ---------- capture ---------- */
const textBox = $('#ideaText');
function setPickerUI(p) {
  document.querySelectorAll('.prio-opt').forEach(b => b.classList.toggle('on', +b.dataset.p === p));
}
document.querySelectorAll('.prio-opt').forEach(b => b.addEventListener('click', () => {
  pickedPriority = +b.dataset.p; setPickerUI(pickedPriority);
}));
textBox.addEventListener('input', () => {
  if (pickedPriority == null) setPickerUI(guessPriority(textBox.value) || 2);
  const due = guessDue(textBox.value);
  showHint(due ? `📅 ${prettyDue(due).label}` : '');
});
function showHint(msg) { const h = $('#hint'); h.textContent = msg; h.hidden = !msg; }

$('#saveBtn').addEventListener('click', saveIdea);
textBox.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveIdea(); });

async function saveIdea() {
  stopListening();
  const text = textBox.value.trim();
  if (!text && !pendingPhoto) { textBox.focus(); return; }
  const idea = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    text: text || 'Photo idea',
    priority: pickedPriority || guessPriority(text) || 2,
    created: Date.now(),
    due: guessDue(text),
    done: false, doneAt: null, snoozeUntil: null,
    photo: pendingPhoto,
  };
  ideas.push(idea);
  textBox.value = ''; pickedPriority = null; setPickerUI(2); showHint(''); clearPhoto();
  render();
  await store.put(idea);
  toast('Saved ✓');
}

/* photo */
$('#photoInput').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  pendingPhoto = await shrinkImage(file, 1280, 0.8);
  $('#photoImg').src = pendingPhoto; $('#photoPreview').hidden = false;
});
$('#photoRemove').addEventListener('click', clearPhoto);
function clearPhoto() { pendingPhoto = null; $('#photoPreview').hidden = true; $('#photoImg').removeAttribute('src'); }
function shrinkImage(file, max, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = url;
  });
}

/* voice */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
$('#micBtn').addEventListener('click', () => rec ? stopListening() : startListening());
function startListening() {
  if (!SR) { keyboardDictationHint(); return; }
  const base = textBox.value ? textBox.value.trimEnd() + ' ' : '';
  let finalText = '';
  rec = new SR();
  rec.lang = navigator.language || 'en-US';
  rec.continuous = true; rec.interimResults = true;
  rec.onresult = e => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
      else interim += e.results[i][0].transcript;
    }
    textBox.value = base + finalText + interim;
    textBox.dispatchEvent(new Event('input'));
  };
  rec.onerror = e => { if (e.error !== 'aborted' && e.error !== 'no-speech') keyboardDictationHint(); };
  rec.onend = () => { rec = null; $('#micBtn').classList.remove('listening'); };
  try { rec.start(); $('#micBtn').classList.add('listening'); }
  catch { rec = null; keyboardDictationHint(); }
}
function stopListening() { if (rec) { rec.stop(); rec = null; } $('#micBtn').classList.remove('listening'); }
function keyboardDictationHint() {
  textBox.focus();
  showHint('Tap the 🎤 on your keyboard to talk instead.');
}

/* ---------- grouping ---------- */
function isResurfaced(i, now) {
  if (i.done) return false;
  if (i.snoozeUntil) return now >= i.snoozeUntil;
  return now - i.created >= settings.resurfaceDays * DAY;
}
const byPriThenOld = (a, b) => b.priority - a.priority || a.created - b.created;

function focusGroups() {
  const now = Date.now(), today = todayISO(), weekOut = iso(addDays(startOfToday(), 7));
  const open = ideas.filter(i => !i.done);
  const used = new Set();
  const take = (list) => { list.forEach(i => used.add(i.id)); return list; };
  const groups = [];
  const due = take(open.filter(i => i.due && i.due <= today).sort((a, b) => a.due.localeCompare(b.due) || byPriThenOld(a, b)));
  if (due.length) groups.push({ title: 'Due now', items: due, alert: true });
  const back = take(open.filter(i => !used.has(i.id) && isResurfaced(i, now)).sort(byPriThenOld));
  if (back.length) groups.push({ title: `Still not done (${settings.resurfaceDays}+ days)`, items: back, alert: true });
  const high = take(open.filter(i => !used.has(i.id) && i.priority === 3).sort((a, b) => a.created - b.created));
  if (high.length) groups.push({ title: 'High priority', items: high });
  const soon = take(open.filter(i => !used.has(i.id) && i.due && i.due <= weekOut).sort((a, b) => a.due.localeCompare(b.due)));
  if (soon.length) groups.push({ title: 'Coming up this week', items: soon });
  const fresh = open.filter(i => !used.has(i.id) && now - i.created < DAY).sort((a, b) => b.created - a.created);
  if (fresh.length) groups.push({ title: 'Just captured', items: fresh });
  return groups;
}
function allGroups() {
  const open = ideas.filter(i => !i.done);
  if (settings.sort === 'priority') {
    return [[3, 'High'], [2, 'Normal'], [1, 'Low']]
      .map(([p, t]) => ({ title: t, items: open.filter(i => i.priority === p).sort((a, b) => b.created - a.created) }))
      .filter(g => g.items.length);
  }
  const t0 = +startOfToday(), groups = new Map();
  open.sort((a, b) => b.created - a.created).forEach(i => {
    const key = i.created >= t0 ? 'Today' : i.created >= t0 - DAY ? 'Yesterday'
      : i.created >= t0 - 6 * DAY ? 'This week'
      : new Date(i.created).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  return [...groups].map(([title, items]) => ({ title, items }));
}
function doneGroups() {
  const done = ideas.filter(i => i.done).sort((a, b) => b.doneAt - a.doneAt);
  return done.length ? [{ title: `Finished (${done.length})`, items: done, clearable: true }] : [];
}

/* ---------- rendering ---------- */
function render() {
  const groups = view === 'focus' ? focusGroups() : view === 'all' ? allGroups() : doneGroups();
  const list = $('#list'); list.replaceChildren();
  $('#sortRow').hidden = view !== 'all';
  document.querySelectorAll('[data-sort]').forEach(b => b.classList.toggle('on', b.dataset.sort === settings.sort));

  const openCount = ideas.filter(i => !i.done).length;
  const needs = focusGroups().filter(g => g.alert).reduce((n, g) => n + g.items.length, 0);
  setTabLabel('focus', 'Focus', needs);
  setTabLabel('all', 'All open', openCount);
  if ('setAppBadge' in navigator) (needs ? navigator.setAppBadge(needs) : navigator.clearAppBadge()).catch(() => {});

  if (!groups.length) {
    const msg = view === 'done' ? 'Nothing checked off yet.'
      : ideas.length ? 'All clear. Nothing needs you right now 🎉' : 'Your ideas will show up here. Type, talk, or snap a photo above.';
    list.append(el('div', 'empty', msg));
    if (view === 'focus' && openCount) {
      const b = el('button', 'chip', `See all ${openCount} open ideas`);
      b.onclick = () => switchView('all');
      list.lastChild.append(el('br'), el('br'), b);
    }
    return;
  }
  for (const g of groups) {
    const h = el('div', 'group-title' + (g.alert ? ' alert' : ''), g.title);
    list.append(h);
    if (g.clearable) {
      const c = el('button', 'chip danger', 'Clear all finished');
      c.style.marginLeft = '8px';
      c.onclick = async () => {
        if (!confirm('Delete all finished ideas for good?')) return;
        for (const i of g.items) await store.del(i.id);
        ideas = ideas.filter(i => !i.done); render();
      };
      h.append(c);
    }
    g.items.forEach(i => list.append(card(i)));
  }
}
function setTabLabel(v, label, n) {
  const b = document.querySelector(`.tab[data-view="${v}"]`);
  b.textContent = label;
  if (n) b.append(el('span', 'count', String(n)));
}

function card(i) {
  const c = el('div', `item p${i.priority}` + (i.done ? ' done' : ''));
  const check = el('button', 'check'); check.setAttribute('aria-label', i.done ? 'Mark not done' : 'Mark done');
  check.onclick = () => toggleDone(i);
  const body = el('div', 'body');
  body.append(el('div', 'text', i.text));
  const meta = el('div', 'meta');
  meta.append(el('span', '', ['', 'Low', 'Normal', 'High'][i.priority]));
  meta.append(el('span', '', prettyAge(i.created)));
  if (i.due && !i.done) { const d = prettyDue(i.due); meta.append(el('span', d.overdue ? 'overdue' : 'due', d.label)); }
  if (i.done && i.doneAt) meta.append(el('span', '', 'Done ' + prettyAge(i.doneAt)));
  if (i.snoozeUntil && i.snoozeUntil > Date.now() && !i.done) meta.append(el('span', '', '💤 snoozed'));
  body.append(meta);
  if (i.photo) { const img = el('img', 'thumb'); img.src = i.photo; img.alt = ''; body.append(img); }
  body.addEventListener('click', e => { if (e.target.closest('.actions')) return; openId = openId === i.id ? null : i.id; render(); });
  if (openId === i.id) body.append(actions(i));
  c.append(check, body);
  return c;
}

function actions(i) {
  const a = el('div', 'actions');
  const btn = (label, fn, cls = 'chip') => { const b = el('button', cls, label); b.onclick = fn; a.append(b); return b; };
  [[3, 'High'], [2, 'Normal'], [1, 'Low']].forEach(([p, t]) => {
    const b = btn(t, () => update(i, { priority: p }));
    if (i.priority === p) b.classList.add('on');
  });
  const date = el('input'); date.type = 'date'; date.value = i.due || ''; date.setAttribute('aria-label', 'Due date');
  date.onchange = () => update(i, { due: date.value || null });
  a.append(date);
  if (!i.done) btn('💤 Remind me in 3 days', () => { update(i, { snoozeUntil: Date.now() + 3 * DAY }); toast('Will bring it back in 3 days'); });
  btn('✏️ Edit', () => {
    const t = el('textarea', 'edit-text'); t.value = i.text; t.rows = 3;
    const save = el('button', 'chip on', 'Save'); save.onclick = () => update(i, { text: t.value.trim() || i.text });
    a.replaceChildren(t, save); t.focus();
  });
  btn('🗑 Delete', async () => {
    if (!confirm('Delete this idea?')) return;
    ideas = ideas.filter(x => x.id !== i.id); await store.del(i.id); openId = null; render();
  }, 'chip danger');
  return a;
}

async function update(i, changes) { Object.assign(i, changes); await store.put(i); render(); }

async function toggleDone(i) {
  const was = i.done;
  await update(i, { done: !was, doneAt: was ? null : Date.now() });
  if (!was) toast('Done ✓', 'Undo', () => update(i, { done: false, doneAt: null }));
}

/* ---------- tabs, sort, toast ---------- */
function switchView(v) {
  view = v; openId = null;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.view === v));
  render();
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => switchView(t.dataset.view)));
document.querySelectorAll('[data-sort]').forEach(b => b.addEventListener('click', () => {
  settings.sort = b.dataset.sort; saveSettings(); render();
}));

let toastTimer;
function toast(msg, actionLabel, action) {
  const t = $('#toast'); t.replaceChildren(el('span', '', msg));
  if (actionLabel) { const b = el('button', '', actionLabel); b.onclick = () => { t.hidden = true; action(); }; t.append(b); }
  t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

/* ---------- settings menu, backup ---------- */
const menu = $('#menu');
$('#menuBtn').onclick = () => { $('#resurfaceDays').value = settings.resurfaceDays; menu.showModal(); };
$('#closeMenu').onclick = () => menu.close();
$('#resurfaceDays').onchange = e => { settings.resurfaceDays = +e.target.value; saveSettings(); render(); };
$('#exportBtn').onclick = () => {
  const blob = new Blob([JSON.stringify({ app: 'idea-inbox', version: 1, exported: new Date().toISOString(), ideas }, null, 1)], { type: 'application/json' });
  const a = el('a'); a.href = URL.createObjectURL(blob); a.download = `idea-inbox-backup-${todayISO()}.json`;
  document.body.append(a); a.click(); a.remove();
};
$('#importInput').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const incoming = Array.isArray(data) ? data : data.ideas;
    let added = 0;
    for (const i of incoming) {
      if (!i || !i.id || !i.text) continue;
      if (!ideas.some(x => x.id === i.id)) { ideas.push(i); added++; }
      await store.put(ideas.find(x => x.id === i.id));
    }
    menu.close(); toast(`Restored ${added} ideas`); render();
  } catch { toast("That file isn't an Idea Inbox backup"); }
};

/* ---------- start ---------- */
(async function start() {
  const saved = await store.all();
  ideas = saved.concat(ideas.filter(i => !saved.some(x => x.id === i.id))); // keep anything typed while loading
  render();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const mode = new URLSearchParams(location.search).get('new');
  if (mode === 'voice') startListening();
  else if (mode === 'text') textBox.focus();
  // Re-check what needs resurfacing whenever the app comes back to the foreground.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
