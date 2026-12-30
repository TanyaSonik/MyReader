const $ = id => document.getElementById(id);
const prefs = JSON.parse(localStorage.prefs || '{"size":20,"theme":"dark","rate":1}');
const savePrefs = () => localStorage.prefs = JSON.stringify(prefs);
let current = null, speaking = false, para = 0, track = 0, audioUrl = null, speakRun = 0, sents = [], cur = 0;

const dbp = new Promise((ok, no) => {
  const r = indexedDB.open('chitalka', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('books', { keyPath: 'id' });
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
async function store(mode, fn) {
  const db = await dbp;
  return new Promise((ok, no) => {
    const t = db.transaction('books', mode), req = fn(t.objectStore('books'));
    t.oncomplete = () => ok(req.result); t.onerror = t.onabort = () => no(t.error);
  });
}
const save = b => store('readwrite', s => s.put(b));

function toast(msg) {
  $('toast').textContent = msg; $('toast').hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => $('toast').hidden = true, 4000);
}

/* ---------- разбор файлов: на выходе только простые блоки текста ---------- */
function decode(buf) {
  const head = new TextDecoder('latin1').decode(buf.slice(0, 200));
  const enc = head.match(/encoding=["']([\w-]+)["']/i)?.[1];
  if (enc) return new TextDecoder(enc).decode(buf);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('windows-1251').decode(buf); }
}
const clean = s => s.replace(/\s+/g, ' ').trim();
const xml = s => new DOMParser().parseFromString(s, 'application/xml');
const all = (node, name) => [...node.getElementsByTagNameNS('*', name)];

function parseFb2(buf) {
  const doc = xml(decode(buf));
  if (all(doc, 'parsererror').length) throw new Error('файл FB2 повреждён');
  const blocks = [];
  const walk = el => {
    for (const c of el.children) {
      const n = c.localName;
      if (n === 'title') { const t = clean([...c.children].map(x => x.textContent).join(' ')); if (t) blocks.push({ h: true, t }); }
      else if (['p', 'v', 'subtitle', 'text-author'].includes(n)) { const t = clean(c.textContent); if (t) blocks.push({ t }); }
      else walk(c);
    }
  };
  const bodies = all(doc, 'body').filter(b => b.getAttribute('name') !== 'notes');
  bodies.forEach(walk);
  const info = all(doc, 'title-info')[0];
  const title = info && clean(all(info, 'book-title')[0]?.textContent || '');
  const image = info && all(all(info, 'coverpage')[0] || info, 'image')[0];
  const href = image && [...image.attributes].find(a => a.localName === 'href')?.value.slice(1);
  const bin = href && all(doc, 'binary').find(b => b.id === href);
  const cover = bin ? `data:${bin.getAttribute('content-type') || 'image/jpeg'};base64,${bin.textContent.replace(/\s/g, '')}` : null;
  return { title, cover, blocks };
}

async function parseEpub(zip) {
  const read = async p => {
    const f = zip.file(p); if (!f) throw new Error('в EPUB нет файла ' + p);
    return decode(await f.async('uint8array'));
  };
  const opfPath = all(xml(await read('META-INF/container.xml')), 'rootfile')[0].getAttribute('full-path');
  const opf = xml(await read(opfPath));
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const items = new Map(all(opf, 'item').map(i => [i.getAttribute('id'), i]));
  const path = i => new URL(i.getAttribute('href'), 'http://x/' + base).pathname.slice(1);
  const blocks = [];
  for (const ref of all(opf, 'itemref')) {
    const item = items.get(ref.getAttribute('idref')); if (!item) continue;
    const doc = new DOMParser().parseFromString(await read(decodeURIComponent(path(item))), 'text/html');
    const sel = 'h1,h2,h3,h4,p,li,blockquote,div';
    for (const el of doc.body.querySelectorAll(sel)) {
      if (el.querySelector(sel)) continue;
      const t = clean(el.textContent); if (t) blocks.push({ h: /^H/.test(el.tagName), t });
    }
  }
  return { title: clean(all(opf, 'title')[0]?.textContent || ''), cover: null, blocks };
}

async function parseDocx(zip) {
  const read = async p => zip.file(p) ? xml(decode(await zip.file(p).async('uint8array'))) : null;
  const val = (node, name) => { const e = node && all(node, name)[0]; return e && [...e.attributes].find(a => a.localName === 'val')?.value; };
  const styles = await read('word/styles.xml');
  const headings = new Set((styles ? all(styles, 'style') : [])
    .filter(s => /^(heading|title|заголовок)/i.test(val(s, 'name') || ''))
    .map(s => [...s.attributes].find(a => a.localName === 'styleId')?.value));
  const doc = await read('word/document.xml');
  all(doc, 'Fallback').forEach(e => e.remove()); // копии надписей для старых версий Word
  const owner = e => { while (e && e.localName !== 'p') e = e.parentElement; return e; };
  const blocks = [];
  for (const p of all(doc, 'p')) {
    const t = clean([...p.getElementsByTagName('*')].filter(e => owner(e) === p)
      .map(e => e.localName === 't' ? e.textContent : ['tab', 'br', 'cr'].includes(e.localName) && e.parentElement.localName === 'r' ? ' ' : '').join(''));
    if (t) blocks.push({ h: headings.has(val(p, 'pStyle')), t });
  }
  return { title: '', cover: null, blocks: joinBroken(blocks) };
}

// после конвертации из PDF абзацы часто разорваны на строки и слова: склеиваем обратно
function joinBroken(blocks) {
  const out = [];
  for (const b of blocks) {
    if (/^\d{1,4}$/.test(b.t)) continue; // номера страниц
    const prev = out[out.length - 1];
    if (prev && !prev.h && !b.h && !/[.!?…:;][»"”)]*$/.test(prev.t) && /^\p{Ll}/u.test(b.t)) {
      prev.t = /\p{L}-$/u.test(prev.t) ? prev.t.slice(0, -1) + b.t : prev.t + ' ' + b.t;
    } else out.push({ ...b });
  }
  return out;
}

async function parseBook(file) {
  let name = file.name, buf = new Uint8Array(await file.arrayBuffer()), book;
  if (/\.(zip|epub|docx)$/i.test(name)) {
    const zip = await JSZip.loadAsync(buf);
    if (zip.file('word/document.xml')) book = await parseDocx(zip);
    else if (zip.file('META-INF/container.xml')) book = await parseEpub(zip);
    else {
      const inner = Object.values(zip.files).find(f => /\.(fb2|txt)$/i.test(f.name));
      if (!inner) throw new Error('в архиве нет книги');
      name = inner.name; buf = await inner.async('uint8array');
    }
  }
  if (!book && /\.fb2$/i.test(name)) book = parseFb2(buf);
  if (!book && /\.txt$/i.test(name)) book = { blocks: decode(buf).split(/\r?\n/).map(clean).filter(Boolean).map(t => ({ t })) };
  if (!book) throw new Error('этот формат пока не открывается');
  if (!book.blocks.length) throw new Error('в файле не нашлось текста');
  book.title ||= file.name.replace(/(\.fb2|\.txt|\.epub|\.docx)?(\.zip)?$/i, '');
  return book;
}

/* ---------- библиотека ---------- */
$('file').onchange = async e => {
  const picked = [...e.target.files]; e.target.value = '';
  const isAudio = f => /\.(mp3|m4a|m4b)$/i.test(f.name);
  const files = [];
  try {
    for (const f of picked) {
      if (!/\.zip$/i.test(f.name)) { files.push(f); continue; }
      toast('Открываю ' + f.name + '…');
      const zip = await JSZip.loadAsync(f);
      const tracks = Object.values(zip.files).filter(x => !x.dir && isAudio(x) && !x.name.startsWith('__MACOSX'));
      if (!tracks.length) { files.push(f); continue; } // это архив с книгой, не с аудио
      for (const t of tracks) files.push(new File([await t.async('blob')], t.name.split('/').pop(), { type: /mp3$/i.test(t.name) ? 'audio/mpeg' : 'audio/mp4' }));
    }
  } catch (err) { return toast('Не получилось: ' + err.message); }
  const audio = files.filter(isAudio).sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
  navigator.storage?.persist?.();
  try {
    if (audio.length) await save({ id: crypto.randomUUID(), type: 'audio', title: audio[0].name.replace(/\.\w+$/, '').replace(audio.length > 1 ? /[\s_-]*\d+$/ : /$/, ''), files: audio.map(f => ({ name: f.name, blob: f })), track: 0, time: 0, progress: 0 });
    for (const f of files.filter(f => !isAudio(f))) {
      toast('Открываю ' + f.name + '…');
      await save({ id: crypto.randomUUID(), type: 'text', ...await parseBook(f), pos: 0, progress: 0 });
    }
    $('toast').hidden = true;
  } catch (err) { toast('Не получилось: ' + err.message); }
  showLibrary();
};

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e;
}

async function showLibrary() {
  stopSpeak(); $('audio').pause(); current = null; sleep = null; closePanel();
  for (const id of ['reader', 'player', 'settings', 'ttsbar', 'audiobar', 'back', 'menu']) $(id).hidden = true;
  $('library').hidden = false; document.body.classList.remove('reading'); $('title').textContent = 'Мои книги';
  const books = await store('readonly', s => s.getAll());
  $('books').replaceChildren(...books.map(b => {
    const del = el('button', { textContent: '✕', ariaLabel: 'Удалить' });
    del.onclick = async e => { e.stopPropagation(); if (confirm(`Удалить «${b.title}»?`)) { await store('readwrite', s => s.delete(b.id)); showLibrary(); } };
    const li = el('li', {},
      b.cover ? el('img', { src: b.cover, alt: '' }) : el('div', { className: 'nocover', textContent: b.type === 'audio' ? '🎧' : '📖' }),
      el('div', { className: 'info' }, b.title, el('progress', { max: 1, value: b.progress }), el('small', { textContent: b.type === 'audio' ? `Аудио, частей: ${b.files.length}` : `Прочитано ${Math.round(b.progress * 100)}%` })),
      del);
    li.onclick = () => open(b);
    return li;
  }));
}

function open(b) {
  current = b; prefs.last = b.id; savePrefs(); $('menu').hidden = false; $('library').hidden = true; $('back').hidden = false; $('title').textContent = b.title;
  if (b.type === 'audio') {
    showSleep();
    $('player').hidden = $('audiobar').hidden = false;
    $('tracks').replaceChildren(...b.files.map((f, i) => el('li', { textContent: f.name, onclick: () => playTrack(i, 0, true) })));
    return playTrack(b.track, b.time, false);
  }
  $('reader').hidden = $('ttsbar').hidden = false; $('menu').textContent = 'Aa';
  document.body.classList.add('reading'); scrollTo(0, 0);
  $('text').replaceChildren(...b.blocks.map(x => el(x.h ? 'h2' : 'p', {}, ...splitSentences(x.t).map(t => el('span', { className: 's', textContent: t })))));
  sents = [...$('text').querySelectorAll('.s')];
  $('copy').replaceChildren(...[...$('text').children].map(c => c.cloneNode(true)));
  cur = b.sent ?? Math.max(0, sents.indexOf($('text').children[b.pos]?.firstChild));
  layout(); goTo(cur); showPercent();
}
const splitSentences = t => t.match(/[^.!?…]+(?:[.!?…]+[»"”)]*\s*|$)|[.!?…]+\s*/g) || [t];
/* страницы: текст разложен колонками шириной в экран и сдвигается вбок */
const GAP = 32;
let page = 0;
function layout() {
  const r = $('reader'), t = $('text');
  r.style.top = document.querySelector('header').offsetHeight + 'px';
  r.style.bottom = $('ttsbar').offsetHeight + 'px';
  for (const n of [t, $('copy')]) n.style.columnWidth = n.style.width = r.clientWidth - GAP + 'px';
}
const pageAt = rect => Math.floor((rect.left - $('text').getBoundingClientRect().left + 2) / ($('reader').clientWidth));
const pageOf = x => pageAt(x.getClientRects()[0] || x.getBoundingClientRect());
const pageCount = () => sents.length ? pageAt([...sents[sents.length - 1].getClientRects()].pop()) + 1 : 1;
/* переворот: лист-копия со старой (или возвращаемой) страницей едет поверх настоящего текста */
const width = () => $('reader').clientWidth;
const setPage = (node, n) => node.style.transform = `translateX(${-n * width()}px)`;
function lift(from, to) { // показать лист над страницей
  setPage($('copy'), Math.min(from, to) === from ? from : to);
  setPage($('text'), Math.max(from, to) === to ? to : from);
  const now = sents.indexOf(document.querySelector('#text .now'));
  const copies = $('copy').querySelectorAll('.s');
  $('copy').querySelector('.now')?.classList.remove('now');
  if (now >= 0) copies[now].classList.add('now');
  $('sheet').hidden = $('shade').hidden = false;
}
function slide(x, ms) { // x: 0 — лист лежит на странице, -ширина — убран влево
  for (const n of [$('sheet'), $('shade')]) n.style.transition = ms ? `transform ${ms}ms ease-in-out, opacity ${ms}ms` : 'none';
  $('sheet').style.transform = `translateX(${x}px)`;
  $('shade').style.opacity = Math.max(0, 1 + x / width()) * .35;
  $('sheet').offsetWidth; // применить до следующего движения
}
function drop() {
  clearTimeout(drop.t); drop.t = 0;
  $('sheet').hidden = $('shade').hidden = true;
  setPage($('text'), page);
}
function showPage(n, turn) {
  const old = page;
  page = Math.max(0, Math.min(pageCount() - 1, n));
  showPercent();
  if (turn && page === old && drop.t) return; // переворот уже идёт
  clearTimeout(drop.t); drop.t = 0;
  if (!turn || page === old) return drop();
  lift(old, page);
  const off = -width() - 30, forward = page > old;
  slide(forward ? 0 : off, 0); slide(forward ? off : 0, 550);
  drop.t = setTimeout(drop, 570);
}
const goTo = (i, turn) => showPage(sents[i] ? pageOf(sents[i]) : 0, turn);
const showPercent = () => $('percent').innerHTML = `<b>${page + 1}</b><span>${page + 1} из ${pageCount()}</span>`;

function setPos(i) {
  cur = current.sent = i;
  current.pos = [...$('text').children].indexOf(sents[i].parentElement);
  current.progress = sents.length > 1 ? i / (sents.length - 1) : 1;
  showPercent(); clearTimeout(setPos.t); const b = current; setPos.t = setTimeout(() => save(b), 300);
}
// страница едет за пальцем
let touch = null, swiped = false;
$('reader').onpointerdown = e => { if (drop.t) drop(); touch = { x: e.clientX, y: e.clientY, dir: 0 }; swiped = false; };
$('reader').onpointermove = e => {
  if (!touch) return;
  const dx = e.clientX - touch.x, dy = e.clientY - touch.y;
  if (!touch.dir && (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy))) return;
  const dir = dx < 0 ? 1 : -1;
  if (dir !== touch.dir) {
    if (page + dir < 0 || page + dir >= pageCount()) return;
    touch.dir = dir; swiped = true; lift(page, page + dir);
  }
  slide(dir > 0 ? Math.min(0, dx) : Math.min(0, dx - width()), 0);
};
$('reader').onpointerup = $('reader').onpointercancel = e => {
  if (!touch) return;
  const { x, dir } = touch, dx = e.clientX - x; touch = null;
  if (!dir) return;
  const turn = e.type === 'pointerup' && dx * dir < -40;
  slide(turn === (dir > 0) ? -width() - 30 : 0, 300);
  if (turn) { page += dir; showPercent(); }
  drop.t = setTimeout(drop, 320);
  if (turn) turned();
};
function turned() {
  const i = sents.findIndex(x => pageOf(x) >= page);
  if (i < 0 || pageOf(sents[i]) !== page) return; // на странице только середина длинной фразы
  if (speaking) jump(i); else setPos(i);
}
function flip(d) {
  const before = page; showPage(page + d, true);
  if (page !== before) turned();
}
addEventListener('resize', () => { if (current?.type === 'text') { layout(); goTo(cur); } });

/* ---------- чтение вслух голосами телефона ---------- */
const synth = window.speechSynthesis;
function fillVoices() {
  const voices = (synth?.getVoices() || []).filter(v => v.lang.startsWith('ru'));
  $('voice').replaceChildren(...voices.map(v => el('option', { value: v.voiceURI, textContent: v.name })));
  if (voices.some(v => v.voiceURI === prefs.voice)) $('voice').value = prefs.voice;
}
if (synth) synth.onvoiceschanged = fillVoices;
let wake = null;
function stopSpeak() {
  speaking = false; speakRun++; clearTimeout(speakFrom.t); clearInterval(speakFrom.poll); synth?.cancel(); wake?.release(); wake = null;
  $('speak').textContent = '▶ Читать вслух';
}
function mark(i) {
  document.querySelector('#text .now')?.classList.remove('now');
  sents[i].classList.add('now'); goTo(i, true); setPos(i);
}
function speakFrom(i, run) {
  if (run !== speakRun) return;
  if (i >= sents.length) return stopSpeak();
  mark(i);
  const u = speakFrom.u = new SpeechSynthesisUtterance(sents[i].textContent); // ссылка нужна: иначе iOS теряет событие конца фразы
  u.lang = 'ru-RU'; u.rate = prefs.rate;
  u.voice = synth.getVoices().find(v => v.voiceURI === prefs.voice) || null;
  let started = false, done = false, quiet = 0;
  const limit = Date.now() + 5000 + u.text.length * 125 / prefs.rate; // дольше фраза звучать не может
  const next = () => { if (done || run !== speakRun) return; done = true; clearInterval(speakFrom.poll); clearTimeout(speakFrom.t); speakFrom(i + 1, run); };
  u.onstart = () => { started = true; clearTimeout(speakFrom.t); };
  u.onend = next;
  u.onerror = e => { if (run === speakRun) { stopSpeak(); toast('Голос не запустился: ' + e.error); } };
  clearTimeout(speakFrom.t); clearInterval(speakFrom.poll);
  speakFrom.t = setTimeout(() => { if (run === speakRun && !started) toast('Голос не отвечает. Выключите беззвучный режим или откройте читалку в Safari.'); }, 4000);
  // запасной способ: айфон иногда не сообщает, что фраза закончилась
  speakFrom.poll = setInterval(() => {
    quiet = synth.speaking || synth.pending ? 0 : quiet + 1;
    if (synth.speaking) started = true;
    if (started && quiet >= 2) next();
    else if (started && Date.now() > limit) { u.onend = u.onerror = null; synth.cancel(); next(); }
  }, 300);
  synth.speak(u);
  started = synth.speaking || synth.pending;
}
function jump(i) {
  i = Math.max(0, Math.min(sents.length - 1, i));
  if (!speaking) return mark(i);
  const run = ++speakRun; synth.cancel(); mark(i);
  setTimeout(() => speakFrom(i, run), 150);
}
$('prev').onclick = () => jump(cur - 2);
$('next').onclick = () => jump(cur + 2);
$('text').onclick = e => { const x = e.target.closest('.s'); if (x && !swiped) jump(sents.indexOf(x)); };
async function keepScreenOn() {
  try { const w = await navigator.wakeLock.request('screen'); if (speaking) { wake?.release(); wake = w; } else w.release(); }
  catch { toast('Не получается удержать экран включённым. Проверьте, не включён ли режим энергосбережения.'); }
}
$('speak').onclick = () => {
  if (speaking) return stopSpeak();
  if (!synth) return toast('В этом браузере нет чтения вслух');
  speaking = true; $('speak').textContent = '⏸ Пауза';
  // просим iOS считать это воспроизведением, а не сигналом уведомления (поддерживается не везде)
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  keepScreenOn();
  speakFrom(cur, ++speakRun);
};
// экран погас: голос всё равно замолкает, поэтому запоминаем фразу и ждём нажатия ▶
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && current?.type === 'text') { if (speaking) stopSpeak(); save(current); }
});

/* ---------- аудиокниги: играют и при выключенном экране ---------- */
const audio = $('audio');
function playTrack(i, time, play) {
  const b = current; track = i;
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audio.src = audioUrl = URL.createObjectURL(b.files[i].blob);
  audio.onloadedmetadata = () => { audio.currentTime = time; audio.playbackRate = prefs.audioRate || 1; };
  [...$('tracks').children].forEach((li, k) => li.classList.toggle('now', k === i));
  if (play) audio.play();
  if (navigator.mediaSession) navigator.mediaSession.metadata = new MediaMetadata({ title: b.files[i].name, album: b.title });
}
let lastSave = 0;
function saveAudio() {
  if (current?.type !== 'audio' || !audio.duration) return;
  Object.assign(current, { track, time: audio.currentTime, progress: (track + audio.currentTime / audio.duration) / current.files.length });
  save(current);
}
audio.onplay = () => { if (sleep?.until && Date.now() >= sleep.until) setSleep(null); };
audio.ontimeupdate = () => { checkSleep(); if (Date.now() - lastSave > 3000) { lastSave = Date.now(); saveAudio(); } };
audio.onpause = saveAudio;
audio.onended = () => {
  const stop = !!sleep?.part; if (stop) setSleep(null);
  if (!current || track + 1 >= current.files.length) return;
  playTrack(track + 1, 0, !stop);
  current.track = track; current.time = 0; save(current);
};
$('rew').onclick = () => audio.currentTime -= 15;
$('fwd').onclick = () => audio.currentTime += 15;
$('speed').onclick = () => {
  const s = [1, 1.25, 1.5, 2, 0.8];
  prefs.audioRate = s[(s.indexOf(prefs.audioRate || 1) + 1) % s.length]; savePrefs();
  audio.playbackRate = prefs.audioRate; $('speed').textContent = prefs.audioRate + '×';
};

/* ---------- настройки ---------- */
function apply() {
  document.body.dataset.theme = prefs.theme;
  document.documentElement.style.setProperty('--size', prefs.size + 'px');
  $('rate').value = prefs.rate; $('speed').textContent = (prefs.audioRate || 1) + '×';
}
$('settings').onclick = e => {
  const d = e.target.dataset;
  if (d.size) prefs.size = Math.min(34, Math.max(15, prefs.size + 2 * d.size));
  if (d.themeSet) prefs.theme = d.themeSet;
  if (d.size || d.themeSet) { savePrefs(); apply(); if (d.size) goTo(cur); else showPercent(); }
};
$('menu').onclick = () => { if (current?.type === 'audio') return sleepMenu(); fillVoices(); $('settings').hidden = !$('settings').hidden; };
$('voice').onchange = e => { prefs.voice = e.target.value; savePrefs(); };
$('rate').onchange = e => { prefs.rate = +e.target.value; savePrefs(); };

/* ---------- выезжающая панель: оглавление и таймер сна ---------- */
function closePanel() { $('panel').hidden = $('veil').hidden = true; }
function openPanel(title, rows) {
  $('settings').hidden = true;
  $('panel').replaceChildren(el('h3', { textContent: title }), ...rows.map(r => {
    const b = el('button', { className: 'item' + (r.on ? ' on' : '') + (r.sub ? ' sub' : '') }, el('span', { textContent: r.text }), el('small', { textContent: r.note || '' }));
    b.onclick = () => { closePanel(); r.go(); };
    return b;
  }));
  $('panel').hidden = $('veil').hidden = false;
  $('panel').querySelector('.on')?.scrollIntoView({ block: 'center' });
}
$('veil').onclick = closePanel;

// в Word-файлах заголовки часто не размечены, поэтому узнаём их и по виду строки
function isHeading(x) {
  if (x.h) return true;
  if (x.t.length > 70 || /[.,;:]$/.test(x.t)) return false;
  if (/^(глава|часть|введение|заключение|предисловие|послесловие|приложение|благодарности|пролог|эпилог)(?![а-яё])/i.test(x.t)) return true;
  return x.t.replace(/[^\p{L}]/gu, '').length > 3 && x.t === x.t.toUpperCase() && /[А-ЯЁ]/.test(x.t);
}
$('toc').onclick = () => {
  const chapters = [];
  let prevHeading = false;
  current.blocks.forEach((x, i) => {
    const heading = isHeading(x), main = heading && /^(глава|часть|введение|заключение|предисловие|послесловие|приложение|благодарности|пролог|эпилог)(?![а-яё])/i.test(x.t);
    if (heading && prevHeading) chapters[chapters.length - 1].text += ' ' + x.t; // название в несколько строк
    else if (heading) chapters.push({ text: x.t, main, first: $('text').children[i].firstChild });
    prevHeading = heading;
  });
  if (!chapters.length) return toast('В этой книге не нашлось названий глав');
  const here = chapters.filter(c => sents.indexOf(c.first) <= cur).length - 1;
  openPanel('Оглавление', chapters.map((c, k) => ({ text: c.text, sub: !c.main, note: 'стр. ' + (pageOf(c.first) + 1), on: k === here, go: () => jump(sents.indexOf(c.first)) })));
};

/* ---------- таймер сна ---------- */
let sleep = null; // { until } по часам или { part: true }
function setSleep(v) { sleep = v; showSleep(); }
function showSleep() {
  if (current?.type !== 'audio') return;
  $('menu').textContent = !sleep ? '🌙' : sleep.part ? '🌙 часть' : `🌙 ${Math.max(1, Math.ceil((sleep.until - Date.now()) / 60000))}м`;
}
function checkSleep() { // по событиям плеера: обычные таймеры айфон при погасшем экране задерживает
  if (sleep?.until && Date.now() >= sleep.until) { setSleep(null); audio.pause(); } else showSleep();
}
function sleepMenu() {
  openPanel('Выключить звук через', [
    ...[15, 30, 45, 60].map(m => ({ text: m + ' минут', on: sleep?.minutes === m, go: () => setSleep({ minutes: m, until: Date.now() + m * 60000 }) })),
    { text: 'В конце этой части', on: !!sleep?.part, go: () => setSleep({ part: true }) },
    { text: 'Не выключать', on: !sleep, go: () => setSleep(null) },
  ]);
}

$('back').onclick = () => { saveAudio(); showLibrary(); };

// при запуске сразу открываем книгу, которую читали последней
async function start() {
  const last = (await store('readonly', s => s.getAll())).find(b => b.id === prefs.last);
  if (!last) return showLibrary();
  $('library').hidden = true;
  open(last);
  toast(last.type === 'audio' ? 'Нажмите ▶, чтобы продолжить' : 'Вы остановились здесь');
}
apply(); start();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
