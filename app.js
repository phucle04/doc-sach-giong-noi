import { db, uid } from './db.js';
import { parse, HELP } from './commands.js';
import { findPhrase, paragraphs } from './highlight.js';
// Trợ lý Gemini được nạp khi cần (chỉ khi bạn đã nhập API key)
let agentMod = null;
const loadAgent = async () => (agentMod ||= await import('./agent.js'));

// Thư viện hiển thị PDF: dùng bản đi kèm app (chạy offline), nếu không có thì tải từ CDN.
const PDFJS_CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/';
let pdfjsLib, PDF_OPTS = {};
try {
  pdfjsLib = await import('./lib/pdf.min.js');
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdf.worker.min.js', import.meta.url).href;
  PDF_OPTS = {
    cMapUrl: new URL('./lib/cmaps/', import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('./lib/standard_fonts/', import.meta.url).href,
  };
} catch {
  pdfjsLib = await import(PDFJS_CDN + 'pdf.min.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_CDN + 'pdf.worker.min.mjs';
}

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

// ---------- Cài đặt ----------
const settings = Object.assign({ dark: false, speakBack: false, zoom: 1, autoSec: 5, geminiKey: '', model: 'gemini-3.8-flash', agentSpeak: true },
  JSON.parse(localStorage.getItem('docsach-settings') || '{}'));
// Bỏ cấu hình Claude cũ
delete settings.apiKey;
if (!/^gemini|^gemma/.test(settings.model)) settings.model = 'gemini-3.8-flash';
const saveSettings = () => localStorage.setItem('docsach-settings', JSON.stringify(settings));
document.body.classList.toggle('dark', settings.dark);

// ---------- Trạng thái ----------
const state = {
  book: null, pdf: null, pageCount: 0, pageEls: [], rendered: new Map(), ratio: 1.414,
  current: 1, notes: [], awaitingNote: false,
};

// ---------- Thông báo nhỏ ----------
let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- Màn hình ----------
function show(screen) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === screen));
}
function openSheet(id) {
  ['notesPanel', 'menuPanel', 'helpPanel'].forEach(s => ($(s).hidden = s !== id));
  $('scrim').hidden = false;
}
function closeSheets() {
  ['notesPanel', 'menuPanel', 'helpPanel'].forEach(s => ($(s).hidden = true));
  $('scrim').hidden = true;
}
const anySheetOpen = () => ['notesPanel', 'menuPanel', 'helpPanel'].some(s => !$(s).hidden);

// ================= THƯ VIỆN =================
async function renderLibrary() {
  const books = (await db.allBooks()).sort((a, b) => (b.lastOpened || b.added) - (a.lastOpened || a.added));
  const list = $('bookList');
  list.replaceChildren();
  $('libEmpty').hidden = books.length > 0;
  for (const b of books) {
    const li = el('li', 'book');
    const img = el('img', 'cover');
    if (b.thumb) img.src = b.thumb;
    img.alt = '';
    const meta = el('div', 'meta');
    meta.append(el('div', 'name', b.name));
    const pct = b.pageCount ? Math.round((b.lastPage / b.pageCount) * 100) : 0;
    meta.append(el('div', 'sub', `Trang ${b.lastPage || 1}/${b.pageCount} · ${pct}%`));
    const prog = el('div', 'progress'); const bar = el('i'); bar.style.width = pct + '%'; prog.append(bar); meta.append(prog);
    const del = el('button', 'del', '🗑'); del.setAttribute('aria-label', 'Xoá sách');
    del.addEventListener('click', async e => {
      e.stopPropagation();
      if (del.dataset.armed) { await db.deleteBook(b.id); renderLibrary(); return; }
      del.dataset.armed = '1'; del.textContent = 'Xoá?'; del.classList.add('armed');
      toast('Bấm "Xoá?" lần nữa để xoá sách và ghi chú của sách');
      setTimeout(() => { delete del.dataset.armed; del.textContent = '🗑'; del.classList.remove('armed'); }, 3500);
    });
    li.append(img, meta, del);
    li.addEventListener('click', () => openBook(b.id));
    list.append(li);
  }
}

async function addBook(file) {
  if (!file) return;
  if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { toast('Chỉ hỗ trợ file PDF'); return; }
  toast('Đang mở sách…', 10000);
  try {
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf.slice(0), ...PDF_OPTS }).promise;
    const page = await pdf.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const scale = 160 / vp.width;
    const c = document.createElement('canvas');
    const v2 = page.getViewport({ scale });
    c.width = v2.width; c.height = v2.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: v2 }).promise;
    const title = file.name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ');
    const id = uid();
    const book = { id, name: title, fileName: file.name, size: file.size, pageCount: pdf.numPages,
      added: Date.now(), lastOpened: Date.now(), lastPage: 1, lastFrac: 0, thumb: c.toDataURL('image/jpeg', 0.7) };
    await db.putFile({ id, blob: new Blob([buf], { type: 'application/pdf' }) });
    await db.putBook(book);
    pdf.destroy();
    navigator.storage?.persist?.();
    $('toast').hidden = true;
    openBook(id);
  } catch (err) {
    console.error(err);
    toast('Không mở được file PDF này');
  }
}

// ================= ĐỌC SÁCH =================
let io;
async function openBook(id) {
  const book = await db.getBook(id);
  const file = await db.getFile(id);
  if (!book || !file) { toast('Không tìm thấy sách'); return; }
  closeBook(false);
  state.book = book;
  book.lastOpened = Date.now(); db.putBook(book);
  show('reader');
  $('bookTitle').textContent = book.name;
  $('pages').replaceChildren(el('div', 'loading', 'Đang tải sách…'));
  const buf = await file.blob.arrayBuffer();
  state.pdf = await pdfjsLib.getDocument({ data: buf, ...PDF_OPTS }).promise;
  state.pageCount = state.pdf.numPages;
  const p1 = await state.pdf.getPage(1);
  const vp = p1.getViewport({ scale: 1 });
  state.ratio = vp.height / vp.width;
  state.notes = await db.notesOf(id);
  buildPages();
  updateNoteBadge();
  requestAnimationFrame(() => scrollToPage(book.lastPage || 1, book.lastFrac || 0, false));
  history.pushState({ reader: true }, '');
}

function closeBook(goLibrary = true) {
  if (mic.wantOn) setHands(false);
  stopAll();
  if (io) io.disconnect();
  state.rendered.forEach(t => t.task?.cancel?.());
  state.rendered.clear();
  if (state.pdf) state.pdf.destroy();
  state.pdf = null; state.book = null; state.pageEls = [];
  if (goLibrary) { closeSheets(); show('library'); renderLibrary(); }
}

function baseWidth() {
  return Math.min($('viewer').clientWidth - 12, 900);
}

function buildPages() {
  const wrap = $('pages');
  wrap.replaceChildren();
  state.rendered.clear();
  const w = baseWidth() * settings.zoom;
  wrap.style.width = Math.max(w, $('viewer').clientWidth) + 'px';
  state.pageEls = [];
  if (io) io.disconnect();
  io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) renderPage(+e.target.dataset.page);
  }, { root: $('viewer'), rootMargin: '120% 0px' });
  for (let i = 1; i <= state.pageCount; i++) {
    const d = el('div', 'page');
    d.dataset.page = i;
    d.style.width = w + 'px';
    d.style.height = (w * (d.ratio = state.ratio)) + 'px';
    d.append(el('span', 'pno', String(i)));
    wrap.append(d);
    state.pageEls.push(d);
    io.observe(d);
  }
  refreshBookmarks();
}

async function renderPage(n) {
  if (!state.pdf || state.rendered.has(n)) return;
  const d = state.pageEls[n - 1];
  const entry = { task: null };
  state.rendered.set(n, entry);
  try {
    const page = await state.pdf.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const ratio = vp1.height / vp1.width;
    const w = parseFloat(d.style.width);
    if (Math.abs(ratio - d.ratio) > 0.01) {
      // Giữ nguyên vị trí đang đọc khi chiều cao trang thay đổi
      const before = d.offsetTop < $('viewer').scrollTop;
      const oldH = d.offsetHeight;
      d.ratio = ratio; d.style.height = w * ratio + 'px';
      if (before) $('viewer').scrollTop += d.offsetHeight - oldH;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const vp = page.getViewport({ scale: (w * dpr) / vp1.width });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    entry.task = page.render({ canvasContext: c.getContext('2d'), viewport: vp });
    await entry.task.promise;
    if (state.rendered.get(n) !== entry) return;
    d.querySelector('canvas')?.remove();
    d.prepend(c);
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.warn(err);
    if (state.rendered.get(n) === entry) state.rendered.delete(n);
  }
}

// Giải phóng bộ nhớ: bỏ hình các trang ở xa
function unloadFar() {
  for (const [n, entry] of state.rendered) {
    if (Math.abs(n - state.current) > 5) {
      entry.task?.cancel?.();
      state.pageEls[n - 1]?.querySelector('canvas')?.remove();
      state.rendered.delete(n);
    }
  }
}

function pageAt(y) {
  const els = state.pageEls;
  let lo = 0, hi = els.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (els[mid].offsetTop <= y) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans + 1;
}

let saveTimer, scrollRaf;
function onScroll() {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = null;
    if (!state.pageEls.length) return;
    const v = $('viewer');
    const n = pageAt(v.scrollTop + v.clientHeight * 0.3);
    if (n !== state.current) { state.current = n; unloadFar(); }
    $('pageInfo').textContent = `Trang ${n}/${state.pageCount}`;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveProgress, 600);
  });
}

function saveProgress() {
  if (!state.book) return;
  const v = $('viewer');
  const d = state.pageEls[state.current - 1];
  state.book.lastPage = state.current;
  state.book.lastFrac = d ? Math.max(0, (v.scrollTop - d.offsetTop) / d.offsetHeight) : 0;
  db.putBook(state.book);
}

function scrollToPage(n, frac = 0, smooth = true) {
  n = Math.max(1, Math.min(state.pageCount, n));
  const d = state.pageEls[n - 1];
  if (!d) return;
  const v = $('viewer');
  const top = d.offsetTop - 4 + frac * d.offsetHeight;
  const far = Math.abs(top - v.scrollTop) > v.clientHeight * 3;
  v.scrollTo({ top, behavior: smooth && !far ? 'smooth' : 'auto' });
  state.current = n;
  $('pageInfo').textContent = `Trang ${n}/${state.pageCount}`;
  renderPage(n);
}

function flashPage(n) {
  const d = state.pageEls[n - 1];
  if (!d) return;
  d.classList.add('flash');
  setTimeout(() => d.classList.remove('flash'), 900);
}

// amount tính theo chiều cao 1 trang sách (1 = một trang, 0.25 = một phần tư trang)
function scrollBy(dir, amount = 1, times = 1) {
  const v = $('viewer');
  const d = state.pageEls[state.current - 1];
  const pageH = d ? d.offsetHeight + 8 : v.clientHeight;
  v.scrollBy({ top: dir * pageH * amount * Math.min(times, 20), behavior: 'smooth' });
}

function setZoom(z) {
  if (!state.pdf) { settings.zoom = z; saveSettings(); return; }
  const v = $('viewer');
  const n = state.current;
  const d = state.pageEls[n - 1];
  const frac = d ? (v.scrollTop - d.offsetTop) / d.offsetHeight : 0;
  settings.zoom = Math.max(0.5, Math.min(3, Math.round(z * 100) / 100));
  saveSettings();
  $('zoomVal').textContent = Math.round(settings.zoom * 100) + '%';
  state.rendered.forEach(t => t.task?.cancel?.());
  const w = baseWidth() * settings.zoom;
  $('pages').style.width = Math.max(w, v.clientWidth) + 'px';
  state.rendered.clear();
  for (const p of state.pageEls) {
    p.querySelector('canvas')?.remove();
    p.style.width = w + 'px';
    p.style.height = w * p.ratio + 'px';
  }
  scrollToPage(n, frac, false);
  v.scrollLeft = (v.scrollWidth - v.clientWidth) / 2;
  // Vẽ lại các trang đang thấy
  for (let i = Math.max(1, n - 1); i <= Math.min(state.pageCount, n + 2); i++) renderPage(i);
}

// ---------- Tự động cuộn ----------
const auto = { on: false, speed: 40, last: 0, raf: 0, acc: 0 };
function autoStep(t) {
  if (!auto.on) return;
  const dt = auto.last ? (t - auto.last) / 1000 : 0;
  auto.last = t;
  auto.acc += auto.speed * dt;
  if (auto.acc >= 1) { const px = Math.floor(auto.acc); $('viewer').scrollTop += px; auto.acc -= px; }
  auto.raf = requestAnimationFrame(autoStep);
}
function startAuto() { auto.on = true; auto.last = 0; auto.raf = requestAnimationFrame(autoStep); updateStopBtn(); }
function stopAuto() { auto.on = false; cancelAnimationFrame(auto.raf); updateStopBtn(); }

// ---------- Đọc to ----------
const tts = { on: false, page: 0, chunks: [], idx: 0, voice: null };
function pickVoice() {
  const voices = speechSynthesis.getVoices();
  tts.voice = voices.find(v => /vi[-_]VN/i.test(v.lang)) || voices.find(v => /^vi/i.test(v.lang)) || null;
}
if ('speechSynthesis' in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }

const ai = { busy: false, talking: false };
const busyTalking = () => tts.on || ai.busy || ai.talking;
function say(text, onend) {
  if (!('speechSynthesis' in window)) { onend?.(); return; }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'vi-VN';
  if (tts.voice) u.voice = tts.voice;
  u.rate = 1;
  u.onend = () => onend?.();
  u.onerror = () => onend?.();
  speechSynthesis.speak(u);
}

async function pageText(n) {
  const page = await state.pdf.getPage(n);
  const tc = await page.getTextContent();
  let out = '';
  for (const it of tc.items) { out += it.str; out += it.hasEOL ? '\n' : (it.str.endsWith(' ') ? '' : ' '); }
  return out.replace(/-\n/g, '').replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
}
function chunkText(t) {
  const parts = t.match(/[^.!?…;:]+[.!?…;:]*\s*/g) || [];
  const out = [];
  let cur = '';
  for (const p of parts) {
    if ((cur + p).length > 220 && cur) { out.push(cur.trim()); cur = ''; }
    cur += p;
    while (cur.length > 260) { const cut = cur.lastIndexOf(' ', 220) > 50 ? cur.lastIndexOf(' ', 220) : 220; out.push(cur.slice(0, cut).trim()); cur = cur.slice(cut); }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
async function startReading(fromPage = state.current, idx = 0) {
  if (!('speechSynthesis' in window)) { toast('Máy không hỗ trợ đọc to'); return; }
  speechSynthesis.cancel();
  tts.on = true; tts.page = fromPage; updateStopBtn();
  const text = await pageText(fromPage);
  if (!tts.on) return;
  tts.chunks = chunkText(text); tts.idx = idx;
  if (fromPage !== state.current) scrollToPage(fromPage);
  if (!tts.chunks.length) {
    toast(`Trang ${fromPage} không có chữ để đọc (có thể là ảnh scan)`);
    if (fromPage < state.pageCount) return startReading(fromPage + 1);
    return stopReading();
  }
  speakNext();
}
function speakNext() {
  if (!tts.on) return;
  if (tts.idx >= tts.chunks.length) {
    if (tts.page < state.pageCount) startReading(tts.page + 1);
    else stopReading();
    return;
  }
  const i = tts.idx;
  say(tts.chunks[i], () => { if (tts.on && tts.idx === i) { tts.idx++; speakNext(); } });
}
function pauseReadingForMic() { if (tts.on) { tts.paused = true; tts.on = false; speechSynthesis.cancel(); } }
function resumeReading() { if (tts.paused) { tts.paused = false; tts.on = true; updateStopBtn(); speakNext(); } }
function stopReading() {
  const was = tts.on || tts.paused;
  tts.on = false; tts.paused = false;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  updateStopBtn();
  // Chế độ nghe liên tục: đọc xong thì nghe lệnh tiếp
  if (was && mic.wantOn) setTimeout(() => { if (mic.wantOn && !mic.on && !busyTalking() && state.book) startListening(); }, 400);
}

function stopAll() { stopAuto(); stopReading(); }
function updateStopBtn() { $('btnStop').hidden = !(auto.on || tts.on); }

// ================= GHI CHÚ =================
async function addNote(text, type = 'note') {
  if (!state.book) return;
  const n = { id: uid(), bookId: state.book.id, page: state.current, text: text.trim(), type, created: Date.now() };
  await db.putNote(n);
  state.notes.push(n);
  updateNoteBadge(); refreshBookmarks();
  if (!$('notesPanel').hidden) renderNotes();
  return n;
}
function updateNoteBadge() {
  const b = $('noteCount');
  b.hidden = !state.notes.length;
  b.textContent = state.notes.length;
}
function refreshBookmarks() {
  state.pageEls.forEach(d => d.querySelectorAll('.mark, .hl').forEach(x => x.remove()));
  for (const n of state.notes) {
    const d = state.pageEls[n.page - 1];
    if (!d) continue;
    if (n.type === 'bookmark' && !d.querySelector('.mark')) d.append(el('span', 'mark'));
    if (n.type === 'highlight') for (const r of n.rects || []) {
      const h = el('div', 'hl');
      h.dataset.id = n.id;
      Object.assign(h.style, { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' });
      d.append(h);
    }
  }
}

// "Tô đậm <đoạn>": tìm đoạn trên trang đang đọc (và trang kế bên) rồi tô màu
async function highlightPhrase(phrase, opts = {}) {
  if (!state.pdf) return;
  phrase = phrase.replace(/^(đoạn văn|đoạn|đọan|câu|dòng|chữ|cụm|từ|doạn)([\s:,.]+|$)/i, '').replace(/^(là|sau|này)[:,]?\s+/i, '').trim();
  if (phrase.length < 3) {
    // Nói "tô đậm đoạn" rồi ngừng: chờ câu tiếp theo là nội dung cần tô
    state.awaitingNote = 'hl'; setMicUI();
    toast('Mời bạn đọc đoạn cần tô…', 3000);
    if (settings.speakBack) say('Mời bạn đọc đoạn cần tô');
    return 'ask';
  }
  const cands = [state.current, state.current + 1, state.current - 1, state.current + 2].filter(p => p >= 1 && p <= state.pageCount);
  let best = null, noText = true;
  for (const p of cands) {
    const r = await findPhrase(state.pdf, p, phrase, pdfjsLib.Util, state.book.id);
    if (!r || r.noText) continue;
    noText = false;
    if (r.score > 0 && (!best || r.score > best.score + 0.03)) best = { ...r, page: p };
  }
  if (noText) { feedback('Trang này là ảnh scan, không có chữ để tô'); return; }
  if (!best || best.score < (settings.geminiKey && !opts.noAgent ? 0.7 : 0.6)) {
    // Không thấy nguyên văn: nhờ AI hiểu ý (VD "tô câu nói về thói quen")
    if (settings.geminiKey && !opts.noAgent) return askAI('tô đậm ' + phrase);
    feedback(`Không tìm thấy “${phrase}” trên trang này`); return;
  }
  const n = { id: uid(), bookId: state.book.id, page: best.page, text: best.text, type: 'highlight', rects: best.rects, created: Date.now() };
  await db.putNote(n);
  state.notes.push(n);
  updateNoteBadge(); refreshBookmarks();
  if (!$('notesPanel').hidden) renderNotes();
  feedback(`Đã tô: “${best.text.length > 60 ? best.text.slice(0, 60) + '…' : best.text}”`);
}
async function highlightParagraph(n) {
  if (!state.pdf) return;
  const page = state.current;
  const paras = await paragraphs(state.pdf, page, pdfjsLib.Util, state.book.id);
  if (!paras.length) { feedback('Trang này là ảnh scan, không có chữ để tô'); return; }
  const idx = n === -1 ? paras.length - 1 : n - 1;
  if (idx < 0 || idx >= paras.length) { feedback(`Trang ${page} chỉ có ${paras.length} đoạn`); return; }
  const p = paras[idx];
  const note = { id: uid(), bookId: state.book.id, page, text: p.text, type: 'highlight', rects: p.rects, created: Date.now() };
  await db.putNote(note);
  state.notes.push(note);
  updateNoteBadge(); refreshBookmarks();
  if (!$('notesPanel').hidden) renderNotes();
  feedback(`Đã tô đoạn ${idx + 1}/${paras.length} trang ${page}`);
}
async function removeLastHighlight() {
  const last = state.notes.filter(n => n.type === 'highlight').sort((a, b) => b.created - a.created)[0];
  if (!last) { feedback('Chưa có đoạn nào được tô'); return; }
  await db.deleteNote(last.id);
  state.notes = state.notes.filter(n => n.id !== last.id);
  updateNoteBadge(); refreshBookmarks(); if (!$('notesPanel').hidden) renderNotes();
  feedback('Đã bỏ tô đoạn vừa rồi');
}
function fmtTime(t) {
  return new Date(t).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
}
function renderNotes() {
  const list = $('noteList');
  list.replaceChildren();
  if (!state.notes.length) { list.append(el('li', 'muted', 'Chưa có ghi chú. Bấm mic và nói "Ghi chú …" để thêm.')); return; }
  const byPage = new Map();
  [...state.notes].sort((a, b) => a.page - b.page || a.created - b.created)
    .forEach(n => { if (!byPage.has(n.page)) byPage.set(n.page, []); byPage.get(n.page).push(n); });
  for (const [page, notes] of byPage) {
    const g = el('li', 'note-group', `Trang ${page}${page === state.current ? ' (đang đọc)' : ''}`);
    g.addEventListener('click', () => { closeSheets(); scrollToPage(page); flashPage(page); });
    list.append(g);
    for (const n of notes) {
      const li = el('li', 'note' + (n.type === 'bookmark' ? ' bm' : n.type === 'highlight' ? ' hlnote' : ''));
      const body = el('div'); body.style.flex = '1';
      const txt = el('div', 'txt', n.text);
      body.append(txt, el('div', 'time', fmtTime(n.created)));
      const edit = el('button', '', '✎'); edit.setAttribute('aria-label', 'Sửa');
      edit.addEventListener('click', () => {
        const ta = el('textarea', 'edit-area'); ta.value = n.text; ta.rows = 3;
        const save = el('button', 'text-btn', 'Lưu');
        save.addEventListener('click', async () => {
          if (ta.value.trim()) { n.text = ta.value.trim(); await db.putNote(n); }
          renderNotes();
        });
        txt.replaceWith(ta); edit.replaceWith(save); ta.focus();
      });
      const del = el('button', '', '✕'); del.setAttribute('aria-label', 'Xoá');
      del.addEventListener('click', async () => {
        await db.deleteNote(n.id);
        state.notes = state.notes.filter(x => x.id !== n.id);
        updateNoteBadge(); refreshBookmarks(); renderNotes();
      });
      li.append(body, edit, del);
      list.append(li);
    }
  }
}
function notesMarkdown() {
  const lines = [`# Ghi chú: ${state.book.name}`, ''];
  const sorted = [...state.notes].sort((a, b) => a.page - b.page || a.created - b.created);
  let last = 0;
  for (const n of sorted) {
    if (n.page !== last) { lines.push('', `## Trang ${n.page}`); last = n.page; }
    lines.push(n.type === 'highlight' ? `- 🖍 > ${n.text}` : `- ${n.type === 'bookmark' ? '🔖 ' : ''}${n.text}`);
  }
  return lines.join('\n').trim() + '\n';
}
async function exportNotes() {
  if (!state.notes.length) { toast('Chưa có ghi chú để xuất'); return; }
  const text = notesMarkdown();
  const fname = `ghi-chu-${state.book.name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40)}.md`;
  const file = new File([text], fname, { type: 'text/markdown' });
  if (caps.downloads) {
    try { await caps.downloads.save({ filename: fname, data: text }); return; }
    catch { /* thử cách khác */ }
  }
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: `Ghi chú ${state.book.name}` }); return; }
    if (navigator.share) { await navigator.share({ title: `Ghi chú ${state.book.name}`, text }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = fname; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function copyNotes() {
  if (!state.notes.length) { toast('Chưa có ghi chú để chép'); return; }
  try { await navigator.clipboard.writeText(notesMarkdown()); toast('Đã chép ghi chú, dán vào đâu cũng được'); }
  catch { toast('Không chép được, hãy dùng nút Xuất'); }
}

// ================= GIỌNG NÓI =================
// Khi app chạy trong trang Claude (artifact), micro của trình duyệt bị chặn nên dùng dịch vụ "dictation" của Claude.
const caps = { dictation: null, downloads: null };
let inClaude = false;
function hookClaude() {
  if (inClaude || !window.claude?.use) return;
  inClaude = true;
  window.claude.use('dictation').then(d => { caps.dictation = d; if (d) wireDictation(d); }).catch(() => {});
  window.claude.use('downloads').then(d => { caps.downloads = d; }).catch(() => {});
}
hookClaude();
[300, 1000, 3000].forEach(t => setTimeout(hookClaude, t));
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

function wireDictation(d) {
  d.onPartial(({ text }) => { mic.interim = text || ''; heard(text || ''); });
  d.onFinal(({ text }) => {
    text = (text || '').trim();
    mic.interim = '';
    clearAuto();
    if (!text) return;
    showTranscript('“' + text + '”');
    handleSpeech(text);
    if (!mic.wantOn && !state.awaitingNote) d.stop().catch(() => {});
  });
  d.onState(({ state: st }) => {
    mic.on = st === 'listening';
    setMicUI();
    if (mic.on) showTranscript(state.awaitingNote ? (state.awaitingNote === 'hl' ? 'Đọc đoạn cần tô… (bấm ✓ để chốt)' : state.awaitingNote === 'ask' ? 'Nói câu hỏi cho trợ lý… (bấm ✓ để chốt)' : 'Đang nghe nội dung ghi chú… (bấm ✓ để chốt)') : 'Đang nghe… (nói xong bấm mic để chốt)');
    else {
      // Bấm ✓ mà máy chưa kịp trả câu chốt: dùng phần đã nghe được
      if (mic.manualDone && mic.interim.trim()) { const t = mic.interim.trim(); mic.interim = ''; handleSpeech(t); }
      mic.manualDone = false;
      setTimeout(() => { if (!mic.on) showTranscript(''); }, 1500);
      if (mic.wantOn) { mic.wantOn = false; updateHandsUI(); }
    }
  });
}
function startDictation() {
  pauseReadingForMic();
  caps.dictation.start().catch(err => {
    mic.on = false; setMicUI();
    if (err?.code === 'not_granted' || /not_granted/.test(String(err?.message || err))) {
      toast('Bạn chưa cho phép micro. Có thể bấm ⌨ để gõ lệnh.', 4000);
      $('cmdForm').hidden = false;
    } else toast('Chưa bật được micro, thử bấm lại nhé');
  });
}
const mic = { rec: null, on: false, wantOn: false, finalText: '', interim: '', manualDone: false, firstAt: 0, timer: 0 };

// Tự chốt: 5 giây sau khi nghe được chữ đầu tiên mà chưa bấm ✓ thì tự làm.
// Riêng lúc đọc nội dung ghi chú thì không giới hạn (bấm ✓ hoặc ngừng nói để chốt).
function heard(text) {
  const t = text.trim();
  if (!t) return;
  const AUTO_MS = (settings.autoSec || 0) * 1000;
  if (state.awaitingNote === 'note' || !AUTO_MS) { showTranscript('“' + t + '”  · bấm ✓ để chốt'); return; }
  if (!mic.firstAt) {
    mic.firstAt = Date.now();
    mic.timer = setInterval(() => {
      const left = AUTO_MS - (Date.now() - mic.firstAt);
      if (left <= 0) { clearAuto(); if (mic.on) finishListening(); return; }
      showTranscript('“' + mic.lastShown + '”  · bấm ✓ hoặc tự làm sau ' + Math.ceil(left / 1000) + 's');
    }, 250);
  }
  mic.lastShown = t;
  const left = AUTO_MS - (Date.now() - mic.firstAt);
  showTranscript('“' + t + '”  · bấm ✓ hoặc tự làm sau ' + Math.max(1, Math.ceil(left / 1000)) + 's');
}
function clearAuto() { clearInterval(mic.timer); mic.timer = 0; mic.firstAt = 0; }

function setMicUI() {
  const active = mic.on || state.awaitingNote;
  $('btnMic').classList.toggle('listening', mic.on && !state.awaitingNote);
  $('btnMic').classList.toggle('waiting-note', state.awaitingNote);
  $('btnMic').classList.toggle('active', active);
  $('btnMic').setAttribute('aria-label', active ? 'Chốt câu vừa nói' : 'Bấm để nói');
  $('btnCancel').hidden = !active || mic.wantOn;
  $('btnKeyboard').hidden = active && !mic.wantOn;
}

// ---------- Chế độ nghe liên tục (rảnh tay) ----------
let wakeLock = null;
async function keepScreenOn(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => (wakeLock = null)); }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
function updateHandsUI() {
  $('btnHands').classList.toggle('on', mic.wantOn);
  $('btnHands').setAttribute('aria-pressed', String(mic.wantOn));
  $('btnMic').classList.toggle('hands', mic.wantOn);
  if (!mic.wantOn) keepScreenOn(false);
  setMicUI();
}
function setHands(on) {
  mic.wantOn = on;
  updateHandsUI();
  if (on) {
    keepScreenOn(true);
    toast('Đã bật nghe liên tục. Cứ nói lệnh, nói "tắt nghe" để tắt.', 3500);
    if (!mic.on) startListening();
  } else {
    stopListening();
    toast('Đã tắt nghe liên tục');
  }
}
function showTranscript(text) {
  const t = $('transcript');
  if (!text) { t.hidden = true; return; }
  t.textContent = text; t.hidden = false;
}

function startListening() {
  if (caps.dictation) { startDictation(); return; }
  if (!SR || inClaude) {
    toast('Trình duyệt này chưa nghe được giọng nói. Hãy dùng Chrome (Android) hoặc Safari (iPhone), hoặc bấm ⌨ để gõ lệnh.', 5000);
    $('cmdForm').hidden = false;
    return;
  }
  if (mic.on) return;
  pauseReadingForMic();
  const rec = new SR();
  rec.lang = 'vi-VN';
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  mic.rec = rec; mic.finalText = ''; mic.interim = ''; mic.manualDone = false;
  rec.onstart = () => {
    mic.on = true; setMicUI();
    if (state.awaitingNote) showTranscript(state.awaitingNote === 'hl' ? 'Đọc đoạn cần tô… (bấm ✓ để chốt)' : state.awaitingNote === 'ask' ? 'Nói câu hỏi cho trợ lý… (bấm ✓ để chốt)' : 'Đang nghe nội dung ghi chú… (bấm ✓ để chốt)');
    else if (mic.wantOn) { if ($('transcript').hidden || /^🎧/.test($('transcript').textContent)) showTranscript('🎧 Đang nghe liên tục, cứ nói lệnh'); }
    else showTranscript('Đang nghe… (nói xong bấm ✓ để chốt)');
  };
  rec.onresult = e => {
    let interim = '', fin = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) fin += r[0].transcript; else interim += r[0].transcript;
    }
    if (fin) mic.finalText += fin;
    mic.interim = interim;
    heard(mic.finalText + interim);
  };
  rec.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      mic.wantOn = false; updateHandsUI();
      toast('Cần cho phép dùng micro trong cài đặt trình duyệt', 4000);
    } else if (e.error === 'network') {
      toast('Nhận giọng nói cần có mạng internet', 3000);
      mic.wantOn = false; updateHandsUI();
    }
  };
  rec.onend = () => {
    if (mic.rec !== rec) return;
    clearAuto();
    mic.on = false; setMicUI();
    const text = (mic.finalText + ' ' + mic.interim).trim();
    if (mic.manualDone) { mic.manualDone = false; }
    else if (text) handleSpeech(text);
    else { showTranscript(''); if (!mic.wantOn && !state.awaitingNote) resumeReading(); }
    if (mic.wantOn || state.awaitingNote) setTimeout(() => { if ((mic.wantOn || state.awaitingNote) && !mic.on && !busyTalking() && state.book) startListening(); }, 350);
  };
  try { rec.start(); } catch (e) { console.warn(e); }
}
// Nút ✓: chốt ngay những gì đã nghe được và thực hiện lệnh
function finishListening() {
  clearAuto();
  mic.manualDone = true;
  if (caps.dictation) { showTranscript('Đang xử lý…'); caps.dictation.stop().catch(() => {}); return; }
  const text = (mic.finalText + ' ' + mic.interim).trim();
  const rec = mic.rec;
  mic.rec = null; mic.on = false;
  try { rec?.abort(); } catch {}
  setMicUI();
  if (text) { showTranscript('“' + text + '” ✓'); handleSpeech(text); }
  else { showTranscript(''); toast('Chưa nghe được gì, bạn bấm mic và nói lại nhé'); resumeReading(); }
  if (state.awaitingNote || mic.wantOn) setTimeout(() => { if ((state.awaitingNote || mic.wantOn) && !mic.on && !busyTalking() && state.book) startListening(); }, 350);
}
// Nút ✕: huỷ, không làm gì cả
function stopListening() {
  clearAuto();
  mic.wantOn = false;
  state.awaitingNote = false;
  mic.interim = ''; mic.finalText = ''; mic.manualDone = false;
  if (caps.dictation) { caps.dictation.stop().catch(() => {}); }
  const rec = mic.rec; mic.rec = null;
  try { rec?.abort(); } catch {}
  mic.on = false; setMicUI(); showTranscript('');
}

function handleSpeech(text) {
  setTimeout(() => showTranscript(mic.wantOn && mic.on ? '🎧 Đang nghe liên tục, cứ nói lệnh' : ''), 1500);
  if (state.awaitingNote === 'ask') {
    state.awaitingNote = false; setMicUI();
    if (/^(huỷ|hủy|thôi|bỏ qua)$/i.test(text.trim())) { showAnswer(''); return; }
    askAI(text);
    return;
  }
  if (state.awaitingNote === 'hl') {
    state.awaitingNote = false; setMicUI();
    if (/^(huỷ|hủy|thôi|bỏ qua)$/i.test(text.trim())) { feedback('Đã huỷ tô đậm'); resumeReading(); return; }
    highlightPhrase(text).then(() => resumeReading());
    return;
  }
  if (state.awaitingNote) {
    state.awaitingNote = false; setMicUI();
    if (/^(huỷ|hủy|thôi|bỏ qua)$/i.test(text.trim())) { feedback('Đã huỷ ghi chú'); resumeReading(); return; }
    addNote(text).then(() => feedback(`Đã ghi chú trang ${state.current}`));
    resumeReading();
    return;
  }
  runCommand(parse(text), text);
}

function feedback(msg) {
  toast(msg);
  if (settings.speakBack && !tts.on) say(msg);
}

async function runCommand(cmd, raw) {
  const wasReading = tts.paused;
  let keepReading = true;
  switch (cmd.action) {
    case 'scroll': scrollBy(cmd.dir, cmd.amount, cmd.times); feedback(cmd.dir > 0 ? 'Lướt xuống' : 'Lướt lên'); break;
    case 'nextPage': scrollToPage(state.current + 1); feedback(`Trang ${state.current}`); keepReading = 'restart'; break;
    case 'prevPage': scrollToPage(state.current - 1); feedback(`Trang ${state.current}`); keepReading = 'restart'; break;
    case 'goto': {
      const p = cmd.page === -1 ? state.pageCount : cmd.page;
      if (p < 1 || p > state.pageCount) { feedback(`Sách chỉ có ${state.pageCount} trang`); break; }
      scrollToPage(p); flashPage(p); feedback(`Đến trang ${p}`); keepReading = 'restart'; break;
    }
    case 'note':
      // "Ghi chú ý chính trang này" => nhờ AI tóm tắt rồi ghi
      if (settings.geminiKey && /^(ý chính|y chinh|tóm tắt|nội dung chính|điểm chính)\b/i.test(cmd.text)) { keepReading = false; await askAI(raw); break; }
      await addNote(cmd.text); feedback(`Đã ghi chú trang ${state.current}: ${cmd.text}`); break;
    case 'ask':
      keepReading = false;
      // Chỉ gọi "trợ lý", "trợ lý AI", "hỏi"... mà chưa nói câu hỏi: chờ câu tiếp theo
      if (/^(trợ lý|trợ lí|tro ly|hỏi|hoi|gemini|ai ơi)( (ai|ơi|gemini|à|nhé))*[.!?]*$/i.test(raw.trim())) {
        if (!settings.geminiKey) { toast('Nhập API key Gemini trong Tuỳ chọn để dùng trợ lý', 3500); break; }
        state.awaitingNote = 'ask'; setMicUI();
        showAnswer('Bạn muốn hỏi gì? Cứ nói câu hỏi, ví dụ "tóm tắt trang này".');
        if (settings.agentSpeak) say('Bạn muốn hỏi gì?');
        return;
      }
      await askAI(raw); break;
    case 'noteAsk':
      state.awaitingNote = 'note'; setMicUI();
      toast('Mời bạn đọc nội dung ghi chú…', 3000);
      if (settings.speakBack) say('Mời bạn đọc nội dung ghi chú');
      return; // onend sẽ mở lại mic
    case 'highlight': if (await highlightPhrase(cmd.text) === 'ask') return; break;
    case 'highlightPara': await highlightParagraph(cmd.n); break;
    case 'unhighlight': await removeLastHighlight(); break;
    case 'bookmark': await addNote(`Đánh dấu trang ${state.current}`, 'bookmark'); feedback(`Đã đánh dấu trang ${state.current}`); break;
    case 'deleteLastNote': {
      const last = [...state.notes].sort((a, b) => b.created - a.created)[0];
      if (!last) { feedback('Chưa có ghi chú nào'); break; }
      await db.deleteNote(last.id);
      state.notes = state.notes.filter(n => n.id !== last.id);
      updateNoteBadge(); refreshBookmarks(); if (!$('notesPanel').hidden) renderNotes();
      feedback('Đã xoá ghi chú: ' + last.text); break;
    }
    case 'showNotes': renderNotes(); openSheet('notesPanel'); break;
    case 'readNotes': {
      keepReading = false; stopReading();
      const here = state.notes.filter(n => n.page === state.current);
      const list = here.length ? here : state.notes.slice(-3);
      if (!list.length) { feedback('Chưa có ghi chú nào'); break; }
      toast(here.length ? `Ghi chú trang ${state.current}` : 'Các ghi chú gần nhất');
      say((here.length ? `Trang ${state.current} có ${here.length} ghi chú. ` : 'Ghi chú gần nhất. ') + list.map(n => n.text).join('. '));
      break;
    }
    case 'exportNotes': exportNotes(); break;
    case 'readAloud': tts.paused = false; startReading(state.current); toast('Đang đọc to. Nói "dừng" để ngừng.'); return;
    case 'handsOff': if (mic.wantOn) setHands(false); else feedback('Micro đã tắt'); return;
    case 'stop':
      if (ai.talking) { stopAgentTalk(); return; }
      if (tts.paused || tts.on || auto.on) { stopAll(); feedback('Đã dừng'); }
      else if (mic.wantOn) { setHands(false); }
      else feedback('Đã dừng');
      tts.paused = false; return;
    case 'autoScroll': startAuto(); feedback('Tự động cuộn. Nói "dừng" để ngừng.'); break;
    case 'faster': auto.speed = Math.min(400, auto.speed * 1.5); if (!auto.on) startAuto(); feedback('Cuộn nhanh hơn'); break;
    case 'slower': auto.speed = Math.max(8, auto.speed / 1.5); if (!auto.on) startAuto(); feedback('Cuộn chậm hơn'); break;
    case 'zoomIn': setZoom(settings.zoom * 1.25); feedback('Phóng to ' + Math.round(settings.zoom * 100) + '%'); break;
    case 'zoomOut': setZoom(settings.zoom / 1.25); feedback('Thu nhỏ ' + Math.round(settings.zoom * 100) + '%'); break;
    case 'zoomReset': setZoom(1); feedback('Vừa màn hình'); break;
    case 'theme': setDark(cmd.value === 'dark'); feedback(cmd.value === 'dark' ? 'Chế độ tối' : 'Chế độ sáng'); break;
    case 'wherePage': feedback(`Bạn đang ở trang ${state.current} trên ${state.pageCount}`); if (!settings.speakBack) say(`Trang ${state.current}`); break;
    case 'library': keepReading = false; history.back(); break;
    case 'close': closeSheets(); break;
    case 'help': renderHelp(); openSheet('helpPanel'); break;
    default:
      if (settings.geminiKey) { keepReading = false; await askAI(raw); break; }
      toast(`Chưa hiểu lệnh: “${raw}”. Nói "trợ giúp" để xem các lệnh.`, 3500);
  }
  if (wasReading && keepReading) {
    if (keepReading === 'restart') { tts.paused = false; startReading(state.current); }
    else resumeReading();
  } else if (wasReading) tts.paused = false;
}

// ================= TRỢ LÝ AI (GEMINI) =================
function showAnswer(text, loading = false) {
  const box = $('answer');
  if (!text) { box.hidden = true; return; }
  $('answerText').textContent = text;
  box.classList.toggle('loading', loading);
  box.hidden = false;
}
function agentSay(text) {
  if (!text || !settings.agentSpeak || !('speechSynthesis' in window)) return;
  // tạm không nghe để micro không bắt lại giọng đọc
  if (mic.on) { const r = mic.rec; mic.rec = null; mic.on = false; try { r?.abort(); } catch {} setMicUI(); }
  ai.talking = true;
  speechSynthesis.cancel();
  const parts = chunkText(text);
  let i = 0;
  const next = () => {
    if (!ai.talking) return;
    if (i >= parts.length) { ai.talking = false; if (mic.wantOn && !mic.on && !busyTalking() && state.book) startListening(); return; }
    say(parts[i++], next);
  };
  next();
}
function stopAgentTalk() { if (ai.talking) { ai.talking = false; speechSynthesis.cancel(); } }

async function askAI(utterance) {
  if (!state.pdf) return;
  if (!settings.geminiKey) { toast('Nhập API key Gemini trong Tuỳ chọn để dùng trợ lý', 3500); return; }
  stopAgentTalk();
  ai.busy = true;
  showAnswer('Gemini đang suy nghĩ…', true);
  const t0 = Date.now();
  const tick = setInterval(() => { if (ai.busy) showAnswer(`Gemini đang suy nghĩ… ${Math.round((Date.now() - t0) / 1000)}s`, true); }, 1000);
  try {
    const { askAgent } = await loadAgent();
    const nums = [state.current, state.current + 1].filter(n => n <= state.pageCount);
    const pages = [];
    for (const num of nums) {
      const paras = await paragraphs(state.pdf, num, pdfjsLib.Util, state.book.id);
      pages.push({ num, paras: paras.map(p => p.text) });
    }
    const notes = state.notes.filter(n => n.type !== 'highlight' || Math.abs(n.page - state.current) <= 1).slice(-30);
    const out = await askAgent({
      apiKey: settings.geminiKey, model: settings.model, utterance,
      book: state.book.name, page: state.current, pageCount: state.pageCount, pages, notes,
    });
    ai.busy = false;
    const done = await runAgentActions(out.actions || []);
    const msg = [out.reply, ...done].filter(Boolean).join(' ');
    showAnswer(msg || 'Xong.');
    agentSay(out.reply);
  } catch (err) {
    console.warn(err);
    ai.busy = false;
    const { describeError } = await loadAgent().catch(() => ({ describeError: () => 'Có lỗi khi hỏi Gemini.' }));
    showAnswer(describeError(err));
  } finally {
    clearInterval(tick);
    ai.busy = false;
    if (mic.wantOn && !mic.on && !busyTalking() && state.book) startListening();
  }
}

async function runAgentActions(actions) {
  const done = [];
  for (const a of actions.slice(0, 6)) {
    const page = a.page >= 1 && a.page <= state.pageCount ? a.page : state.current;
    switch (a.type) {
      case 'goto_page': scrollToPage(page); flashPage(page); done.push(`(Đã đến trang ${page})`); break;
      case 'scroll': scrollBy(a.amount < 0 ? -1 : 1, Math.min(Math.abs(a.amount) || 1, 1), Math.max(1, Math.round(Math.abs(a.amount)))); break;
      case 'highlight_text': {
        const r = await findPhrase(state.pdf, page, a.text, pdfjsLib.Util, state.book.id);
        if (r && r.score >= 0.6) {
          const n = { id: uid(), bookId: state.book.id, page, text: r.text, type: 'highlight', rects: r.rects, created: Date.now() };
          await db.putNote(n); state.notes.push(n); updateNoteBadge(); refreshBookmarks();
          if (page !== state.current) scrollToPage(page);
          done.push('(Đã tô đoạn trên trang ' + page + ')');
        } else done.push('(Không tô được đoạn đó)');
        break;
      }
      case 'add_note': if (a.text) {
        const n = { id: uid(), bookId: state.book.id, page, text: a.text.trim(), type: 'note', created: Date.now() };
        await db.putNote(n); state.notes.push(n); updateNoteBadge();
        done.push('(Đã ghi chú trang ' + page + ')');
      } break;
      case 'bookmark': {
        const n = { id: uid(), bookId: state.book.id, page, text: `Đánh dấu trang ${page}`, type: 'bookmark', created: Date.now() };
        await db.putNote(n); state.notes.push(n); updateNoteBadge(); refreshBookmarks();
        done.push('(Đã đánh dấu trang ' + page + ')');
        break;
      }
      case 'read_aloud': startReading(page); break;
      case 'stop': stopAll(); break;
    }
  }
  if (!$('notesPanel').hidden) renderNotes();
  return done;
}

// ================= KHỞI ĐỘNG =================
function setDark(on) {
  settings.dark = on; saveSettings();
  document.body.classList.toggle('dark', on);
  $('optDark').checked = on;
  document.querySelector('meta[name=theme-color]').content = on ? '#222a36' : '#1f3a5f';
}
function renderHelp() {
  const ul = $('helpList');
  ul.replaceChildren();
  for (const [k, v] of HELP) { const li = el('li'); li.append(el('b', '', '“' + k + '”'), el('span', '', v)); ul.append(li); }
}

$('fileInput').addEventListener('change', e => { addBook(e.target.files[0]); e.target.value = ''; });
$('btnBack').addEventListener('click', () => history.back());
window.addEventListener('popstate', () => {
  if (anySheetOpen()) { closeSheets(); history.pushState({ reader: true }, ''); return; }
  if (state.book) { saveProgress(); closeBook(true); }
});
$('viewer').addEventListener('scroll', onScroll, { passive: true });
$('viewer').addEventListener('touchstart', () => { if (auto.on) stopAuto(); }, { passive: true });

$('btnMic').addEventListener('click', () => {
  stopAgentTalk();
  // Đang nghe: bấm lần nữa để chốt câu và thực hiện luôn
  if (mic.on) { finishListening(); return; }
  if (state.awaitingNote) { startListening(); return; }
  startListening();
});
$('btnCancel').addEventListener('click', () => { stopListening(); toast('Đã huỷ'); resumeReading(); });
$('btnStop').addEventListener('click', () => { stopAll(); toast('Đã dừng'); });
$('btnCloseAnswer').addEventListener('click', () => { stopAgentTalk(); showAnswer(''); });
$('optApiKey').value = settings.geminiKey;
$('optApiKey').addEventListener('change', e => { settings.geminiKey = e.target.value.trim(); saveSettings(); updateAgentStatus(); });
saveSettings();
$('optModel').value = settings.model;
$('optModel').addEventListener('change', e => { settings.model = e.target.value; saveSettings(); });
$('optAgentSpeak').checked = settings.agentSpeak;
$('optAgentSpeak').addEventListener('change', e => { settings.agentSpeak = e.target.checked; saveSettings(); });
function updateAgentStatus() { $('agentStatus').textContent = settings.geminiKey ? 'Đã bật trợ lý Gemini' : 'Chưa có key, trợ lý đang tắt'; }
updateAgentStatus();
$('btnKeyboard').addEventListener('click', () => { const f = $('cmdForm'); f.hidden = !f.hidden; if (!f.hidden) $('cmdInput').focus(); });
$('cmdForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('cmdInput').value.trim();
  if (!v) return;
  $('cmdInput').value = '';
  handleSpeech(v);
});

$('btnNotes').addEventListener('click', () => { renderNotes(); openSheet('notesPanel'); });
$('btnCloseNotes').addEventListener('click', closeSheets);
$('btnExport').addEventListener('click', exportNotes);
$('btnCopy').addEventListener('click', copyNotes);
$('noteForm').addEventListener('submit', async e => {
  e.preventDefault();
  const v = $('noteInput').value.trim();
  if (!v) return;
  $('noteInput').value = '';
  await addNote(v);
  toast(`Đã lưu ghi chú trang ${state.current}`);
});
$('btnMenu').addEventListener('click', () => { $('zoomVal').textContent = Math.round(settings.zoom * 100) + '%'; openSheet('menuPanel'); });
$('btnCloseMenu').addEventListener('click', closeSheets);
$('btnHelp').addEventListener('click', () => { renderHelp(); openSheet('helpPanel'); });
$('btnHelpLib').addEventListener('click', () => { renderHelp(); openSheet('helpPanel'); });
$('btnCloseHelp').addEventListener('click', closeSheets);
$('scrim').addEventListener('click', closeSheets);
function showAutoSec() { $('autoVal').textContent = settings.autoSec ? settings.autoSec + ' giây' : 'Tắt'; }
showAutoSec();
$('btnAutoDown').addEventListener('click', () => { settings.autoSec = Math.max(0, (settings.autoSec || 0) - 1); saveSettings(); showAutoSec(); });
$('btnAutoUp').addEventListener('click', () => { settings.autoSec = Math.min(30, (settings.autoSec || 0) + 1); saveSettings(); showAutoSec(); });
$('btnZoomIn').addEventListener('click', () => setZoom(settings.zoom * 1.25));
$('btnZoomOut').addEventListener('click', () => setZoom(settings.zoom / 1.25));
$('btnHands').addEventListener('click', () => setHands(!mic.wantOn));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (mic.wantOn) { keepScreenOn(true); if (!mic.on && !busyTalking() && state.book) startListening(); }
});
$('optDark').checked = settings.dark;
$('optDark').addEventListener('change', e => setDark(e.target.checked));
$('optSpeakBack').checked = settings.speakBack;
$('optSpeakBack').addEventListener('change', e => { settings.speakBack = e.target.checked; saveSettings(); });

let resizeT;
window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => state.pdf && setZoom(settings.zoom), 250); });
document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });

// Gợi ý cài lên màn hình chính
let deferredPrompt;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); deferredPrompt = e;
  const h = $('installHint');
  h.hidden = false; h.textContent = '';
  const b = el('button', 'text-btn wide', '📲 Cài ứng dụng lên điện thoại');
  b.addEventListener('click', async () => { deferredPrompt.prompt(); await deferredPrompt.userChoice; h.hidden = true; });
  h.append(b);
});
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
if (!standalone && /iphone|ipad|ipod/i.test(navigator.userAgent)) {
  const h = $('installHint');
  h.hidden = false;
  h.textContent = 'Để cài lên iPhone: bấm nút Chia sẻ (ô vuông có mũi tên) rồi chọn "Thêm vào MH chính".';
}

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {});
}
renderLibrary();

// Cho phép thử nghiệm từ console
window.__docsach = { parse, runCommand, handleSpeech, state, settings };
