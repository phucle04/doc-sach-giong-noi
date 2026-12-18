// Tìm đoạn chữ bạn vừa đọc trên trang PDF và trả về vị trí để tô màu.
// So khớp gần đúng: bỏ dấu, chấp nhận nghe sai vài chữ.
import { fold } from './commands.js';

const textCache = new Map(); // "bookId:page" -> { words, pageW, pageH }

// Tách trang thành các từ, mỗi từ có khung toạ độ (tính theo tỉ lệ 0..1 của trang)
async function pageWords(pdf, pageNum, Util, cacheKey) {
  if (textCache.has(cacheKey)) return textCache.get(cacheKey);
  const page = await pdf.getPage(pageNum);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const words = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const tx = Util.transform(vp.transform, it.transform);
    const h = Math.hypot(tx[2], tx[3]);
    const left = tx[4], top = tx[5] - h;
    const width = it.width * vp.scale;
    const str = it.str;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(str))) {
      const x0 = left + (m.index / str.length) * width;
      const x1 = left + ((m.index + m[0].length) / str.length) * width;
      const key = fold(m[0]).norm.replace(/[^\p{L}\p{N}]/gu, '');
      if (!key) continue;
      words.push({ raw: m[0], key, x: x0 / vp.width, y: top / vp.height, w: (x1 - x0) / vp.width, h: (h * 1.15) / vp.height });
    }
  }
  const out = { words };
  textCache.set(cacheKey, out);
  return out;
}

function close(a, b) {
  if (a === b) return 1;
  if (Math.abs(a.length - b.length) > 2) return 0;
  // khoảng cách Levenshtein nhỏ
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  const d = dp[a.length][b.length];
  const len = Math.max(a.length, b.length);
  if (d === 1 && len >= 3) return 0.7;
  if (d === 2 && len >= 6) return 0.5;
  return 0;
}

// Điểm khớp giữa câu nói và một đoạn từ trên trang (so khớp theo thứ tự, cho phép thiếu/thừa vài từ)
function align(spoken, words, start, end) {
  const n = spoken.length, m = end - start;
  const dp = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1] + close(spoken[i - 1], words[start + j - 1].key));
  return dp[n][m];
}

export async function findPhrase(pdf, pageNum, phrase, Util, bookId) {
  const spoken = fold(phrase).norm.split(/\s+/).map(w => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
  if (!spoken.length) return null;
  const { words } = await pageWords(pdf, pageNum, Util, bookId + ':' + pageNum);
  if (!words.length) return { noText: true };
  const n = spoken.length;
  let best = null;
  // Thử các cửa sổ bắt đầu ở mỗi từ khớp với 1 trong 2 từ đầu câu nói
  for (let s = 0; s < words.length; s++) {
    if (!(close(spoken[0], words[s].key) || (n > 1 && close(spoken[1], words[s].key)))) continue;
    for (const len of [n - 1, n, n + 1, n + 2, Math.round(n * 1.3)]) {
      if (len < 1) continue;
      const e = Math.min(words.length, s + len);
      const sc = align(spoken, words, s, e) / Math.max(n, e - s);
      if (!best || sc > best.score) best = { score: sc, start: s, end: e };
    }
  }
  if (!best) return { score: 0 };
  // Bỏ các từ thừa ở cuối không khớp
  while (best.end - best.start > 1 && !spoken.some(w => close(w, words[best.end - 1].key))) best.end--;
  const sel = words.slice(best.start, best.end);
  return { score: best.score, text: sel.map(w => w.raw).join(' '), rects: mergeRects(sel) };
}

// Gộp các từ cùng dòng thành một khung
function mergeRects(ws) {
  const rects = [];
  for (const w of ws) {
    const last = rects[rects.length - 1];
    if (last && Math.abs(last.y - w.y) < w.h * 0.5 && w.x >= last.x - 0.01) {
      const r = Math.max(last.x + last.w, w.x + w.w);
      last.w = r - last.x; last.h = Math.max(last.h, w.h);
    } else rects.push({ x: w.x, y: w.y, w: w.w, h: w.h });
  }
  return rects.map(r => ({ x: +(r.x - 0.003).toFixed(4), y: +r.y.toFixed(4), w: +(r.w + 0.012).toFixed(4), h: +r.h.toFixed(4) }));
}

// Chia trang thành các đoạn văn (dựa vào khoảng cách dòng và thụt đầu dòng)
export async function paragraphs(pdf, pageNum, Util, bookId) {
  const { words } = await pageWords(pdf, pageNum, Util, bookId + ':' + pageNum);
  if (!words.length) return [];
  // gom từ thành dòng
  const lines = [];
  for (const w of words) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - w.y) < w.h * 0.5) { last.words.push(w); last.x1 = Math.max(last.x1, w.x + w.w); }
    else lines.push({ y: w.y, h: w.h, x0: w.x, x1: w.x + w.w, words: [w] });
  }
  lines.sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const gaps = [];
  for (let i = 1; i < lines.length; i++) gaps.push(lines[i].y - lines[i - 1].y);
  const sorted = [...gaps].filter(g => g > 0).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const minX = Math.min(...lines.map(l => l.x0));
  const maxX = Math.max(...lines.map(l => l.x1));
  const paras = [];
  let cur = null;
  lines.forEach((l, i) => {
    const gap = i ? l.y - lines[i - 1].y : Infinity;
    const indent = l.x0 - minX > 0.015;
    const prev = lines[i - 1];
    // dòng trước ngắn và kết thúc bằng dấu câu => hết đoạn
    const prevEnds = prev && prev.x1 < maxX - 0.08 && /[.!?:…"”»)]$/.test(prev.words[prev.words.length - 1].raw);
    const newPara = !cur || gap > median * 1.35 || gap < 0 || indent || prevEnds;
    if (newPara) { cur = { lines: [] }; paras.push(cur); }
    cur.lines.push(l);
  });
  // Bỏ tiêu đề (1 dòng, chữ to hơn hẳn) để "đoạn thứ 1" là đoạn văn đầu tiên
  const hs = words.map(w => w.h).sort((a, b) => a - b);
  const medH = hs[Math.floor(hs.length / 2)];
  const body = paras.filter(p => !(p.lines.length === 1 && p.lines[0].h > medH * 1.25));
  return body.map(p => {
    const ws = p.lines.flatMap(l => l.words);
    return { text: ws.map(w => w.raw).join(' '), rects: mergeRects(ws) };
  });
}
