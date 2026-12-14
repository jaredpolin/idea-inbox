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
// Audio is stored as raw bytes, not a Blob: iPhones can lose Blobs kept in browser storage.
async function toRecord(i) {
  const r = { ...i };
  if (i.audio instanceof Blob) { r.audioData = await i.audio.arrayBuffer(); r.audioType = i.audio.type; }
  delete r.audio;
  return r;
}
function fromRecord(r) {
  const i = { ...r };
  if (r.audioData) i.audio = new Blob([r.audioData], { type: r.audioType || 'audio/mp4' });
  delete i.audioData; delete i.audioType;
  return i;
}
const store = {
  all: async () => (await tx('readonly', s => s.getAll())).map(fromRecord),
  put: async idea => { const rec = await toRecord(idea); return tx('readwrite', s => s.put(rec)); },
  del: id => tx('readwrite', s => s.delete(id)),
};
// Save and tell the person loudly if it ever fails.
async function persist(i) {
  i.syncDirty = true;
  try { await store.put(i); scheduleSync(); return true; }
  catch (e) { console.error(e); toast('⚠️ Could not save that note. Please try again.'); return false; }
}
const isOpen = i => !i.done && !i.archived;
const isDaily = i => isOpen(i) && !i.goal; // long-term goals live in their own tab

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
const guessGoal = text => /\b(long[- ]term|my goal|goal is|lifetime goal|bucket list|one day i want)\b/i.test(text);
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
let pickedPriority = null;
let goalPicked = false;  // null = let the app guess
let pendingPhoto = null;

// If the page and this script ever come from different app versions, a missing button
// must never stop your notes from showing: fall back to a harmless stand-in element.
const $ = s => document.querySelector(s) || document.createElement('div');
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/* ---------- capture ---------- */
const textBox = $('#ideaText');
function setPickerUI(p) {
  document.querySelectorAll('.prio-opt').forEach(b => b.classList.toggle('on', +b.dataset.p === p));
}
document.querySelectorAll('.prio-opt').forEach(b => b.addEventListener('click', () => {
  pickedPriority = +b.dataset.p; setPickerUI(pickedPriority);
}));
textBox.value = localStorage.getItem('idea-inbox-draft') || '';
textBox.addEventListener('input', () => {
  localStorage.setItem('idea-inbox-draft', textBox.value);
  if (pickedPriority == null) setPickerUI(guessPriority(textBox.value) || 2);
  const due = guessDue(textBox.value);
  showHint(due ? `📅 ${prettyDue(due).label}` : '');
});
function showHint(msg) { const h = $('#hint'); h.textContent = msg; h.hidden = !msg; }

$('#saveBtn').addEventListener('click', saveIdea);
$('#goalBtn').addEventListener('click', () => { goalPicked = !goalPicked; $('#goalBtn').classList.toggle('on', goalPicked); });
textBox.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveIdea(); });

async function saveIdea() {
  const text = textBox.value.trim();
  if (!text && !pendingPhoto) { textBox.focus(); return; }
  const idea = {
    id: newId(),
    text: text || 'Photo idea',
    priority: pickedPriority || guessPriority(text) || 2,
    goal: goalPicked || guessGoal(text),
    created: Date.now(),
    due: guessDue(text),
    done: false, doneAt: null, snoozeUntil: null,
    photo: pendingPhoto,
  };
  ideas.push(idea);
  textBox.value = ''; pickedPriority = null; setPickerUI(2); goalPicked = false; $('#goalBtn').classList.remove('on'); showHint(''); clearPhoto();
  render();
  if (await persist(idea)) toast('Saved ✓');
  localStorage.removeItem('idea-inbox-draft');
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

/* ---------- voice recording ---------- */
const recBtn = $('#recBtn'), hero = $('.hero'), wave = $('#wave'), ring = $('#ring'), recStatus = $('#recStatus');
let rec = null; // { stream, recorder, chunks, ctx, analyser, started, raf, timer }
recBtn.addEventListener('click', () => rec ? stopRecording() : startRecording());

function pickMime() {
  if (!window.MediaRecorder) return '';
  for (const t of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg']) if (MediaRecorder.isTypeSupported(t)) return t;
  return '';
}

async function startRecording() {
  if (!navigator.mediaDevices || !window.MediaRecorder) { toast("This browser can't record audio"); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC(); // created inside the tap so phones allow it
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    ctx.close();
    recStatus.textContent = 'Allow microphone access to record';
    toast('Microphone permission is needed');
    return;
  }
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const mime = pickMime();
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  rec = { stream, recorder, chunks: [], ctx, analyser, started: Date.now(), levels: [] };
  recorder.ondataavailable = e => { if (e.data && e.data.size) rec && rec.chunks.push(e.data); };
  recorder.start(1000);
  if (navigator.vibrate) navigator.vibrate(30);
  hero.classList.add('recording');
  $('#micIcon').toggleAttribute('hidden', true); $('#stopIcon').toggleAttribute('hidden', false);
  recBtn.setAttribute('aria-label', 'Stop recording');
  wave.hidden = false;
  drawLoop();
}

function drawLoop() {
  if (!rec) return;
  const { analyser } = rec;
  const data = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (const v of data) { const x = (v - 128) / 128; sum += x * x; }
  const level = Math.min(1, Math.sqrt(sum / data.length) * 4); // 0..1
  rec.levels.push(level);
  if (rec.levels.length > 90) rec.levels.shift();
  ring.style.transform = `scale(${1 + level * 0.35})`;

  // scrolling level bars
  const g = wave.getContext('2d'), W = wave.width, H = wave.height;
  g.clearRect(0, 0, W, H);
  g.fillStyle = '#ef4444';
  const n = 90, bw = W / n;
  rec.levels.forEach((l, i) => {
    const h = Math.max(4, l * H);
    const x = (n - rec.levels.length + i) * bw;
    g.beginPath();
    if (g.roundRect) g.roundRect(x + bw * 0.2, (H - h) / 2, bw * 0.6, h, 3); else g.rect(x + bw * 0.2, (H - h) / 2, bw * 0.6, h);
    g.fill();
  });
  const secs = Math.floor((Date.now() - rec.started) / 1000);
  recStatus.textContent = `● Recording  ${Math.floor(secs / 60)}:${pad(secs % 60)}  — tap to stop`;
  rec.raf = requestAnimationFrame(drawLoop);
}

function stopRecording() {
  const r = rec; if (!r) return;
  rec = null;
  cancelAnimationFrame(r.raf);
  hero.classList.remove('recording');
  $('#micIcon').toggleAttribute('hidden', false); $('#stopIcon').toggleAttribute('hidden', true);
  recBtn.setAttribute('aria-label', 'Start recording');
  ring.style.transform = '';
  wave.hidden = true;
  recStatus.textContent = 'Tap to record an idea';
  if (navigator.vibrate) navigator.vibrate([20, 40, 20]);
  const duration = Math.round((Date.now() - r.started) / 1000);
  r.recorder.onstop = async () => {
    r.stream.getTracks().forEach(t => t.stop());
    r.ctx.close().catch(() => {});
    const type = r.recorder.mimeType || (r.chunks[0] && r.chunks[0].type) || 'audio/webm';
    const audio = new Blob(r.chunks, { type });
    if (!audio.size) { toast("Didn't catch any audio, try again"); return; }
    const idea = {
      id: newId(), text: '', priority: 2, created: Date.now(), due: null,
      done: false, doneAt: null, snoozeUntil: null, photo: null,
      audio, duration, transcript: 'pending',
    };
    ideas.push(idea);
    render();
    if (await persist(idea)) toast('Voice note saved ✓ Turning it into text…');
    queueTranscription(idea);
  };
  r.recorder.stop();
}

/* ---------- transcription (on the phone, free) ---------- */
let worker = null, queue = [], busy = false;
const progress = new Map(); // id -> status text
function getWorker() {
  if (!worker) {
    worker = new Worker('transcribe-worker.js', { type: 'module' });
    worker.onmessage = onWorkerMessage;
    worker.onerror = () => { worker = null; failCurrent('Speech engine failed to start'); };
  }
  return worker;
}
let current = null;
function queueTranscription(idea) {
  if (!queue.some(i => i.id === idea.id) && (!current || current.id !== idea.id)) queue.push(idea);
  progress.set(idea.id, 'Waiting to turn into text…');
  pump();
}
async function pump() {
  if (busy || !queue.length) return;
  busy = true;
  current = queue.shift();
  progress.set(current.id, 'Turning speech into text…');
  render();
  try {
    const pcm = await decodeTo16k(current.audio);
    getWorker().postMessage({ id: current.id, audio: pcm }, [pcm.buffer]);
  } catch (e) {
    failCurrent("Couldn't read the recording");
  }
}
async function decodeTo16k(blob) {
  const buf = await blob.arrayBuffer();
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const decoder = new OAC(1, 16000, 16000);
  const audio = await new Promise((res, rej) => {
    const p = decoder.decodeAudioData(buf, res, rej);
    if (p && p.then) p.then(res, rej);
  });
  // already resampled to 16 kHz by the 16 kHz context; mix to mono
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let i = 0; i < ch.length; i++) out[i] += ch[i] / audio.numberOfChannels;
  }
  return out;
}
async function onWorkerMessage({ data }) {
  const idea = ideas.find(i => i.id === data.id);
  if (data.type === 'loading') {
    progress.set(data.id, `Getting speech engine ready (first time only)… ${data.percent}%`);
    updateProgress(data.id);
    return;
  }
  if (data.type === 'working') { progress.set(data.id, 'Turning speech into text…'); updateProgress(data.id); return; }
  if (data.type === 'done') {
    progress.delete(data.id);
    if (idea) {
      const text = data.text.replace(/^\s*\[.*?\]\s*$/, '').trim(); // drop "[BLANK_AUDIO]" style markers
      idea.text = text || '';
      idea.transcript = text ? 'done' : 'empty';
      const p = guessPriority(text); if (p && idea.priority === 2) idea.priority = p;
      if (!idea.due) idea.due = guessDue(text);
      if (guessGoal(text)) idea.goal = true;
      await persist(idea);
    }
  } else if (data.type === 'error') {
    console.warn('Transcription error:', data.message);
    progress.delete(data.id);
    if (idea) { idea.transcript = 'failed'; await persist(idea); }
    toast(navigator.onLine ? "Couldn't turn that into text. Tap Try again on the note." : "You're offline. Voice note saved; tap Try again later.");
  }
  busy = false; current = null;
  render();
  pump();
}
async function failCurrent(msg) {
  if (current) { current.transcript = 'failed'; progress.delete(current.id); await persist(current); }
  busy = false; current = null; toast(msg); render(); pump();
}
function updateProgress(id) {
  const n = document.querySelector(`[data-progress="${id}"]`);
  if (n) n.textContent = progress.get(id) || '';
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const audioUrls = new Map();
function audioUrl(i) {
  if (!audioUrls.has(i.id)) audioUrls.set(i.id, URL.createObjectURL(i.audio));
  return audioUrls.get(i.id);
}

/* ---------- grouping ---------- */
function isResurfaced(i, now) {
  if (!isDaily(i)) return false;
  if (i.snoozeUntil) return now >= i.snoozeUntil;
  return now - i.created >= settings.resurfaceDays * DAY;
}
const byPriThenOld = (a, b) => b.priority - a.priority || a.created - b.created;

function focusGroups() {
  const now = Date.now(), today = todayISO(), weekOut = iso(addDays(startOfToday(), 7));
  const open = ideas.filter(isDaily);
  const used = new Set();
  const take = (list) => { list.forEach(i => used.add(i.id)); return list; };
  const groups = [];
  const reminders = take(open.filter(i => i.remindAt && i.remindAt > now - 6 * 3600000).sort((a, b) => a.remindAt - b.remindAt));
  if (reminders.length) groups.push({ title: '⏰ Today\'s focus', items: reminders, alert: true });
  const due = take(open.filter(i => !used.has(i.id) && i.due && i.due <= today).sort((a, b) => a.due.localeCompare(b.due) || byPriThenOld(a, b)));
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
  const open = ideas.filter(isDaily);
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
  const done = ideas.filter(i => i.done && !i.archived).sort((a, b) => b.doneAt - a.doneAt);
  return done.length ? [{ title: `Finished (${done.length})`, items: done, clearable: true }] : [];
}
function goalGroups() {
  const goals = ideas.filter(i => isOpen(i) && i.goal).sort((a, b) => b.priority - a.priority || a.created - b.created);
  return goals.length ? [{ title: `🎯 Long-term goals (${goals.length})`, items: goals }] : [];
}
function archiveGroups() {
  const arch = ideas.filter(i => i.archived).sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
  return arch.length ? [{ title: `Archived (${arch.length})`, items: arch }] : [];
}

/* ---------- rendering ---------- */
function render() {
  const groups = view === 'focus' ? focusGroups() : view === 'all' ? allGroups() : view === 'goals' ? goalGroups() : view === 'done' ? doneGroups() : archiveGroups();
  const list = $('#list'); list.replaceChildren();
  $('#sortRow').hidden = view !== 'all';
  document.querySelectorAll('[data-sort]').forEach(b => b.classList.toggle('on', b.dataset.sort === settings.sort));

  const openCount = ideas.filter(isDaily).length;
  const needs = focusGroups().filter(g => g.alert).reduce((n, g) => n + g.items.length, 0);
  setTabLabel('focus', 'Focus', needs);
  setTabLabel('all', 'All open', openCount);
  setTabLabel('goals', 'Goals', ideas.filter(i => isOpen(i) && i.goal).length);
  if ('setAppBadge' in navigator) (needs ? navigator.setAppBadge(needs) : navigator.clearAppBadge()).catch(() => {});

  if (!groups.length) {
    const msg = view === 'done' ? 'Nothing checked off yet.' : view === 'goals' ? 'No long-term goals yet. Tap 🎯 Goal before saving, or open a note\'s ⋯ and tap 🎯 Make long-term goal.' : view === 'archive' ? 'Nothing archived. Open a note and tap 📦 Archive to tuck it away here.'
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
      const c = el('button', 'chip', '📦 Archive all finished');
      c.style.marginLeft = '8px';
      c.onclick = async () => {
        for (const i of g.items) { i.archived = true; i.archivedAt = Date.now(); await persist(i); }
        render(); toast('Moved to Archive');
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
  const c = el('div', `item p${i.priority}` + (i.done ? ' done' : '') + (i.archived ? ' archived' : ''));
  const check = el('button', 'check'); check.setAttribute('aria-label', i.done ? 'Mark not done' : 'Mark done');
  check.onclick = () => toggleDone(i);
  const body = el('div', 'body');
  const t = i.transcript;
  if (i.audio && (t === 'pending' || progress.has(i.id))) {
    const pn = el('div', 'text pending', progress.get(i.id) || 'Turning speech into text…');
    pn.dataset.progress = i.id; body.append(pn);
  } else if (i.audio && !i.text) {
    body.append(el('div', 'text pending', t === 'failed' ? '🎙️ Voice note (not turned into text yet)' : '🎙️ Voice note (no words heard)'));
  } else body.append(el('div', 'text', i.text));
  if (i.audio && t === 'failed') {
    const r = el('button', 'chip on retry', '🔄 Try again'); r.onclick = () => { i.transcript = 'pending'; queueTranscription(i); render(); };
    body.append(r);
  }
  const meta = el('div', 'meta');
  if (i.audio) meta.append(el('span', '', `🎙️ ${Math.floor((i.duration || 0) / 60)}:${pad((i.duration || 0) % 60)}`));
  meta.append(el('span', '', ['', 'Low', 'Normal', 'High'][i.priority]));
  meta.append(el('span', '', prettyAge(i.created)));
  if (i.due && isOpen(i)) { const d = prettyDue(i.due); meta.append(el('span', d.overdue ? 'overdue' : 'due', d.label)); }
  if (i.done && i.doneAt) meta.append(el('span', '', '✓ Done ' + prettyAge(i.doneAt)));
  if (i.archived) meta.append(el('span', '', '📦 Archived'));
  if (i.goal) meta.append(el('span', 'goal-tag', '🎯 Goal'));
  if (i.snoozeUntil && i.snoozeUntil > Date.now() && isOpen(i)) meta.append(el('span', '', '💤 snoozed'));
  if (i.remindAt && isOpen(i)) {
    const at = new Date(i.remindAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    meta.append(el('span', i.remindAt <= Date.now() ? 'overdue' : 'due', (i.remindAt <= Date.now() ? '⏰ Was due ' : '⏰ Reminder ') + at));
  }
  body.append(meta);
  if (i.photo) { const img = el('img', 'thumb'); img.src = i.photo; img.alt = ''; body.append(img); }
  if (i.audio) { const au = el('audio'); au.controls = true; au.preload = 'metadata'; au.src = audioUrl(i); body.append(au); }
  body.addEventListener('click', e => { if (e.target.closest('.actions, audio, .retry')) return; openId = openId === i.id ? null : i.id; render(); });
  if (openId === i.id) body.append(actions(i));
  const more = el('button', 'more', '⋯'); more.setAttribute('aria-label', 'Options');
  more.onclick = () => { openId = openId === i.id ? null : i.id; render(); };
  c.append(check, body, more);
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
  if (i.done) btn('↩️ Not done yet', () => { update(i, { done: false, doneAt: null }); toast('Moved back to your open ideas'); });
  if (isOpen(i)) {
    if (i.goal) btn('📋 Move to daily list', () => { update(i, { goal: false }); toast('Moved to your daily list'); });
    else btn('🎯 Make long-term goal', () => { update(i, { goal: true }); openId = null; toast('Moved to Goals 🎯'); });
  }
  if (i.archived) btn('📤 Unarchive', () => { update(i, { archived: false, archivedAt: null }); toast('Back in your ideas'); });
  else btn('📦 Archive', () => { update(i, { archived: true, archivedAt: Date.now() }); openId = null; toast('Archived', 'Undo', () => update(i, { archived: false, archivedAt: null })); });
  if (isOpen(i)) {
    const row = el('div', 'remind-row');
    row.append(el('span', 'remind-label', '⏰ Ping me in'));
    [[10, '10 min'], [30, '30 min'], [60, '1 hr'], [120, '2 hr'], [180, '3 hr']].forEach(([m, t]) => {
      const b = el('button', 'chip remind', t); b.onclick = () => setReminder(i, m); row.append(b);
    });
    if (i.remindAt && i.remindAt > Date.now()) { const c = el('button', 'chip', 'Clear'); c.onclick = () => update(i, { remindAt: null }); row.append(c); }
    a.append(row);
  }
  if (isDaily(i)) btn('💤 Remind me in 3 days', () => { update(i, { snoozeUntil: Date.now() + 3 * DAY }); toast('Will bring it back in 3 days'); });
  btn('✏️ Edit', () => {
    const t = el('textarea', 'edit-text'); t.value = i.text; t.rows = 3;
    const save = el('button', 'chip on', 'Save'); save.onclick = () => update(i, { text: t.value.trim() || i.text, transcript: i.audio ? 'done' : i.transcript });
    a.replaceChildren(t, save); t.focus();
  });
  btn('🗑 Delete', async () => {
    if (!confirm('Delete this note forever? This cannot be undone.\n\n(Tip: use Archive to just put it away.)')) return;
    ideas = ideas.filter(x => x.id !== i.id); openId = null; render();
    try { await store.del(i.id); } catch { toast('⚠️ Could not delete. Try again.'); }
    queueRemoteDelete(i);
  }, 'chip danger');
  return a;
}

async function update(i, changes) { Object.assign(i, changes); render(); await persist(i); }

async function toggleDone(i) {
  const was = i.done;
  if (!was) toast('Done ✓ Moved to the Done tab', 'Undo', () => update(i, { done: false, doneAt: null }));
  else toast('Moved back to your open ideas');
  await update(i, { done: !was, doneAt: was ? null : Date.now() });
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
  t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), actionLabel ? 7000 : 3500);
}

/* ---------- settings menu, backup ---------- */
const menu = $('#menu');
$('#menuBtn').onclick = () => { $('#resurfaceDays').value = settings.resurfaceDays; showSyncStatus(); menu.showModal(); };
$('#closeMenu').onclick = () => menu.close();
function applyTextSize() {
  document.documentElement.className = settings.textSize || '';
  document.querySelectorAll('#sizePick .chip').forEach(b => b.classList.toggle('on', b.dataset.size === (settings.textSize || '')));
}
document.querySelectorAll('#sizePick .chip').forEach(b => b.addEventListener('click', () => { settings.textSize = b.dataset.size; saveSettings(); applyTextSize(); }));
applyTextSize();
$('#resurfaceDays').onchange = e => { settings.resurfaceDays = +e.target.value; saveSettings(); render(); };
const blobToDataURL = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });
$('#exportBtn').onclick = async () => {
  const out = [];
  for (const i of ideas) out.push(i.audio instanceof Blob ? { ...i, audio: await blobToDataURL(i.audio) } : i);
  const blob = new Blob([JSON.stringify({ app: 'idea-inbox', version: 2, exported: new Date().toISOString(), ideas: out }, null, 1)], { type: 'application/json' });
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
      if (!i || !i.id || (!i.text && !i.audio)) continue;
      if (typeof i.audio === 'string') i.audio = await (await fetch(i.audio)).blob();
      if (!ideas.some(x => x.id === i.id)) { ideas.push(i); added++; }
      await store.put(ideas.find(x => x.id === i.id));
    }
    menu.close(); toast(`Restored ${added} ideas`); render();
  } catch { toast("That file isn't an Idea Inbox backup"); }
};


/* ---------- nightly email: copy note text to your private GitHub repo ---------- */
// Only text, time, priority and dates are copied. Audio and photos stay on the phone.
const SYNC_KEY = 'idea-inbox-sync-token';
const syncRepo = () => localStorage.getItem('idea-inbox-sync-repo') ||
  `${location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : 'me'}/idea-inbox-data`;
const syncToken = () => localStorage.getItem(SYNC_KEY);
const notePath = i => `notes/${iso(new Date(i.created))}/${i.id}.json`;
const b64 = str => { const bytes = new TextEncoder().encode(str); let bin = ''; bytes.forEach(b => (bin += String.fromCharCode(b))); return btoa(bin); };
function gh(path, opts = {}) {
  return fetch(`https://api.github.com/repos/${syncRepo()}${path ? '/' + path : ''}`, {
    ...opts,
    headers: { Authorization: `Bearer ${syncToken()}`, Accept: 'application/vnd.github+json', ...(opts.headers || {}) },
  });
}
function noteRecord(i) {
  return {
    id: i.id, day: iso(new Date(i.created)), created: new Date(i.created).toISOString(),
    kind: i.audio ? 'voice' : i.photo ? 'photo' : 'typed',
    text: i.text || '', priority: i.priority, due: i.due || null,
    done: !!i.done, archived: !!i.archived, goal: !!i.goal,
  };
}
async function pushNote(i) {
  const path = notePath(i);
  const body = sha => JSON.stringify({ message: `Note ${i.id}`, content: b64(JSON.stringify(noteRecord(i), null, 1)), ...(sha ? { sha } : {}) });
  let res = await gh(`contents/${path}`, { method: 'PUT', body: body(i.syncSha) });
  if (res.status === 409 || res.status === 422) { // out of step: look up the current copy and retry
    const cur = await gh(`contents/${path}`);
    const sha = cur.ok ? (await cur.json()).sha : undefined;
    res = await gh(`contents/${path}`, { method: 'PUT', body: body(sha) });
  }
  if (!res.ok) throw new Error('sync ' + res.status);
  i.syncSha = (await res.json()).content.sha;
}
function queueRemoteDelete(i) {
  if (!i.syncSha) return;
  const q = JSON.parse(localStorage.getItem('idea-inbox-sync-deletes') || '[]');
  q.push({ path: notePath(i), sha: i.syncSha });
  localStorage.setItem('idea-inbox-sync-deletes', JSON.stringify(q));
  scheduleSync();
}
let syncing = null, syncAgain = false, syncTimer = null;
function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(runSync, 800); }
async function runSync() {
  if (!syncToken() || !navigator.onLine) return;
  if (syncing) { syncAgain = true; return syncing; }
  syncing = (async () => {
    let failed = false;
    const q = JSON.parse(localStorage.getItem('idea-inbox-sync-deletes') || '[]');
    while (q.length) {
      const d = q[0];
      const res = await gh(`contents/${d.path}`, { method: 'DELETE', body: JSON.stringify({ message: 'Deleted note', sha: d.sha }) }).catch(() => null);
      if (!res || (!res.ok && res.status !== 404 && res.status !== 409 && res.status !== 422)) { failed = true; break; }
      q.shift(); localStorage.setItem('idea-inbox-sync-deletes', JSON.stringify(q));
    }
    // Wait for voice notes to finish turning into text before copying them.
    for (const i of ideas.filter(i => i.syncDirty && i.transcript !== 'pending')) {
      try { await pushNote(i); i.syncDirty = false; await store.put(i); }
      catch { failed = true; break; }
    }
    localStorage.setItem('idea-inbox-sync-status', failed ? 'error' : 'ok');
    if (menu.open) showSyncStatus();
  })();
  await syncing; syncing = null;
  if (syncAgain) { syncAgain = false; runSync(); }
}
window.addEventListener('online', runSync);

// Bring back any notes that are in the private repo but not on this phone (e.g. after reinstalling the app).
async function restoreFromRepo() {
  try {
    const repo = await (await gh('')).json();
    const tree = await gh(`git/trees/${repo.default_branch || 'main'}?recursive=1`);
    if (!tree.ok) return 0;
    const paths = (await tree.json()).tree.map(t => t.path).filter(p => /^notes\/\d{4}-\d\d-\d\d\/[^/]+\.json$/.test(p));
    let added = 0;
    for (const path of paths) {
      const id = path.split('/').pop().replace(/\.json$/, '');
      if (ideas.some(i => i.id === id)) continue;
      const res = await gh(`contents/${path}`);
      if (!res.ok) continue;
      const meta = await res.json();
      const n = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(meta.content.replace(/\s/g, '')), c => c.charCodeAt(0))));
      const idea = {
        id: n.id || id, text: n.text || (n.kind === 'voice' ? '🎙️ Voice note (recording was only on the old install)' : ''),
        priority: n.priority || 2, created: Date.parse(n.created) || Date.now(), due: n.due || null,
        done: !!n.done, doneAt: n.done ? Date.parse(n.created) : null, archived: !!n.archived, archivedAt: n.archived ? Date.now() : null,
        snoozeUntil: null, photo: null, syncSha: meta.sha, syncDirty: false,
      };
      ideas.push(idea); await store.put(idea); added++;
    }
    if (added) render();
    return added;
  } catch (e) { console.warn('restore failed', e); return 0; }
}

function showSyncStatus() {
  const on = !!syncToken();
  $('#syncOff').hidden = on; $('#syncOn').hidden = !on;
  const pending = ideas.filter(i => i.syncDirty).length;
  $('#syncState').textContent = !on ? '' :
    localStorage.getItem('idea-inbox-sync-status') === 'error' ? '⚠️ Last copy didn\'t go through. It will retry automatically.' :
    pending ? `Copying ${pending} note${pending === 1 ? '' : 's'}…` : '✓ Connected. Your notes are copied for the nightly email.';
}
$('#syncConnect').onclick = async () => {
  // Keep only characters a GitHub token can contain (drops stray spaces, line breaks, invisible characters).
  const token = $('#syncTokenInput').value.replace(/[^A-Za-z0-9_]/g, '');
  if (!token) { $('#syncTokenInput').focus(); return; }
  const fail = msg => { localStorage.removeItem(SYNC_KEY); showSyncStatus(); $('#syncState').textContent = ''; alert(msg); };
  if (!/^(github_pat_|ghp_)/.test(token)) return fail("That doesn't look like a GitHub token. It should start with github_pat_. Copy the whole code again and paste it.");
  localStorage.setItem(SYNC_KEY, token);
  const who = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
  if (!who) return fail("Couldn't reach GitHub. Check your internet connection and try again.");
  if (who.status === 401) return fail('GitHub says this token is not valid. It may be cut off when copied, expired, or deleted. Make a new token and paste the whole code.');
  // Use the account the token belongs to, so the right private repo is found whatever web address the app is opened from.
  const login = who.ok ? (await who.json()).login : null;
  if (login) localStorage.setItem('idea-inbox-sync-repo', `${login}/idea-inbox-data`);
  const res = await gh('').catch(() => null);
  if (!res) return fail("Couldn't reach GitHub. Check your internet connection and try again.");
  if (!res.ok) return fail(`The token works, but it isn't allowed to use the repository "${syncRepo()}" (GitHub answered ${res.status}). Edit the token: under Repository access choose "Only select repositories" and pick ${syncRepo().split('/')[1]}. Under Permissions, set Contents to "Read and write".`);
  $('#syncState').textContent = 'Checking…'; $('#syncOn').hidden = false; $('#syncOff').hidden = true;
  // Make sure it can write, not just read.
  const perms = (await res.json()).permissions;
  if (perms && !perms.push) return fail('The token can see the repository but can\'t save to it. Edit the token: under Permissions, set Contents to "Read and write".');
  $('#syncTokenInput').value = '';
  const restored = await restoreFromRepo();
  if (restored) toast(`Restored ${restored} note${restored === 1 ? '' : 's'} from your private copy`);
  for (const i of ideas) i.syncDirty = true; // copy everything once
  for (const i of ideas) await store.put(i);
  toast('Connected ✓ Copying your notes…');
  showSyncStatus();
  await runSync();
};
$('#syncDisconnect').onclick = () => {
  if (!confirm('Stop copying notes for the nightly email on this phone?')) return;
  localStorage.removeItem(SYNC_KEY); showSyncStatus();
};

/* ---------- one-tap email of today's notes (opens your mail app, nothing else needed) ---------- */
$('#emailTodayBtn').onclick = () => {
  const t0 = +startOfToday();
  const todays = ideas.filter(i => i.created >= t0).sort((a, b) => a.created - b.created);
  const day = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  if (!todays.length) { toast('No notes yet today'); return; }
  const line = i => {
    const t = new Date(i.created).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const text = i.text || (i.audio ? '(voice note, not turned into text yet)' : '(photo)');
    const extra = [i.priority === 3 ? 'High priority' : '', i.due ? prettyDue(i.due).label : '', i.done ? 'Done' : ''].filter(Boolean).join(', ');
    return `${t}  ${text}${extra ? `  [${extra}]` : ''}`;
  };
  const body = `My ideas from ${day}\n\n` + todays.map(line).join('\n');
  location.href = `mailto:?subject=${encodeURIComponent(`💡 My ideas from ${day} (${todays.length})`)}&body=${encodeURIComponent(body)}`;
};

/* ---------- focus reminders: start a timer in the iPhone Clock app via the "Idea Timer" shortcut ---------- */
const TIMER_SHORTCUT = 'Idea Timer';
async function setReminder(i, minutes) {
  await update(i, { remindAt: Date.now() + minutes * 60000, remindMinutes: minutes });
  scheduleInAppPings();
  const isApple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document;
  if (isApple) {
    location.href = `shortcuts://run-shortcut?name=${encodeURIComponent(TIMER_SHORTCUT)}&input=text&text=${minutes}`;
  } else {
    toast(`⏰ Set for ${minutes >= 60 ? minutes / 60 + ' hr' : minutes + ' min'}. The app pings you if it's open.`);
  }
}
// Backup: if the app happens to be open when a reminder is due, ping inside the app too.
const pingTimers = new Map();
function scheduleInAppPings() {
  pingTimers.forEach(clearTimeout); pingTimers.clear();
  for (const i of ideas.filter(i => isOpen(i) && i.remindAt && i.remindAt > Date.now())) {
    pingTimers.set(i.id, setTimeout(() => {
      if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
      render();
      alert(`⏰ Time for: ${i.text || 'your voice note'}`);
    }, Math.min(i.remindAt - Date.now(), 2 ** 31 - 1)));
  }
}

/* ---------- start ---------- */
(async function start() {
  const saved = await store.all();
  ideas = saved.concat(ideas.filter(i => !saved.some(x => x.id === i.id))); // keep anything typed while loading
  render();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const mode = new URLSearchParams(location.search).get('new');
  if (mode === 'text') textBox.focus();
  // Finish any voice notes that weren't turned into text yet (e.g. the app was closed mid-way).
  ideas.filter(i => i.audio && i.transcript === 'pending').forEach(queueTranscription);
  runSync();
  // Re-check what needs resurfacing whenever the app comes back to the foreground.
  scheduleInAppPings();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); scheduleInAppPings(); } });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
