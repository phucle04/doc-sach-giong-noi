// Hiểu câu nói tiếng Việt và đổi thành lệnh cho ứng dụng.
// Không cần mạng hay khoá API: so khớp theo từ khoá, bỏ dấu để nhận được cả khi máy nghe sai dấu.

const strip = c => c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
// Bỏ dấu từng ký tự để vị trí trong chuỗi gốc và chuỗi bỏ dấu khớp nhau.
export function fold(text) {
  const orig = text.normalize('NFC');
  const chars = orig.split('');
  const norm = chars.map(c => { const s = strip(c).toLowerCase(); return s.length === 1 ? s : c.toLowerCase(); }).join('');
  return { orig, norm };
}

const DIGIT = { khong: 0, nhat: 1, mot: 1, mots: 1, hai: 2, ba: 3, bon: 4, tu: 4, nam: 5, lam: 5, sau: 6, bay: 7, tam: 8, chin: 9 };
// "hai trăm ba mươi lăm" -> 235, "12" -> 12
export function parseNumber(str) {
  const d = str.match(/\d+/);
  if (d) return parseInt(d[0], 10);
  const words = str.split(/\s+/).filter(Boolean);
  let total = 0, cur = 0, seen = false;
  for (const w of words) {
    if (w in DIGIT) { cur += DIGIT[w]; seen = true; }
    else if (w === 'muoi') { cur = (cur || 1) * 10; seen = true; }
    else if (w === 'tram') { total += (cur || 1) * 100; cur = 0; seen = true; }
    else if (w === 'nghin' || w === 'ngan') { total = (total + (cur || 1)) * 1000; cur = 0; seen = true; }
    else if (w === 'linh' || w === 'le') { seen = true; }
    else if (seen) break;
  }
  return seen ? total + cur : null;
}

const has = (norm, ...keys) => keys.some(k => new RegExp('(^|\\s)' + k + '($|\\s)').test(norm));

// Lấy phần nội dung sau từ khoá (giữ nguyên dấu từ câu gốc).
function after(orig, norm, keys) {
  for (const k of keys) {
    const m = new RegExp('(^|\\s)' + k + '(?=[\\s:,.]|$)').exec(norm);
    if (m) {
      return orig.slice(m.index + m[0].length)
        .replace(/^[\s:,.\-]+/, '')
        .replace(/^(là|rằng|la|rang)\s+/i, '')
        .trim();
    }
  }
  return null;
}

const lead0 = norm => norm.split(' ').slice(0, 5).join(' ');
const NOTE_KEYS = ['ghi chu lai', 'ghi chu', 'ghi lai', 'ghi nho', 'note lai', 'note', 'nhat ky', 'luu y'];

export function parse(text) {
  const { orig, norm: raw } = fold(text.trim());
  const norm = raw.replace(/[.,!?;:"“”]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return { action: 'none' };

  // Tô đậm (highlight) một đoạn trên trang
  const HL_KEYS = ['to dam lai', 'to dam', 'boi dam', 'in dam', 'lam dam', 'to mau', 'to vang', 'highlight', 'danh dau doan', 'danh dau cau', 'gach chan', 'boi den', 'boi vang'];
  if (has(norm, 'bo to dam', 'xoa to dam', 'huy to dam', 'bo to mau', 'xoa to mau', 'bo highlight', 'xoa highlight')) return { action: 'unhighlight' };
  if (!/^(ghi chu|ghi lai|ghi nho|note)( |$)/.test(norm) && HL_KEYS.some(k => has(lead0(norm), k))) {
    // "tô đậm đoạn thứ 2 (trong trang)", "tô đậm đoạn đầu", "tô đậm đoạn cuối"
    const pm = norm.match(/(?:to dam|boi dam|in dam|lam dam|to mau|to vang|highlight|boi den|boi vang|gach chan|danh dau) (?:doan|khoan|paragraph) (thu |so )?(.+?)( (trong|cua|o) trang( nay)?)?$/);
    if (pm) {
      const rest = pm[2].trim();
      if (/^(dau|dau tien|thu nhat|nhat)$/.test(rest)) return { action: 'highlightPara', n: 1 };
      if (/^(cuoi|cuoi cung)$/.test(rest)) return { action: 'highlightPara', n: -1 };
      if (pm[1] || /^[\d]+$|^(mot|hai|ba|bon|tu|nam|sau|bay|tam|chin|muoi)( |$)/.test(rest)) {
        const n = /^nhat$/.test(rest) ? 1 : parseNumber(rest);
        if (n != null && rest.split(' ').length <= 3) return { action: 'highlightPara', n };
      }
    }
    const body = after(orig, raw, HL_KEYS) || '';
    return { action: 'highlight', text: body.replace(/^(cho tôi|cho toi|giúp tôi|giup toi)\s+/i, '').trim() };
  }

  // Ghi chú phải xét trước vì nội dung ghi chú có thể chứa từ "trang", "xuống"...
  const lead = norm.split(' ').slice(0, 4).join(' ');
  const notNote = /^(xem|mo|doc|xoa|dong|an|xuat|chia se|gui|tai|huy|danh sach|tat ca)( |$)/.test(norm);
  if (!notNote && NOTE_KEYS.some(k => has(lead, k))) {
    const body = after(orig, raw, NOTE_KEYS) || '';
    const clean = body.replace(/^(trang này|trang nay)[\s:,.]*/i, '').trim();
    return clean ? { action: 'note', text: clean } : { action: 'noteAsk' };
  }
  if (has(norm, 'danh dau', 'bookmark', 'luu trang')) return { action: 'bookmark' };

  // Câu hỏi về nội dung sách: nhờ trợ lý AI (nếu đã bật)
  if (/^(hoi|tro ly|tro li|gemini|ai oi|cho toi hoi|cho minh hoi)( |$)/.test(norm) ||
      has(norm, 'tom tat', 'giai thich', 'nghia la gi', 'co nghia', 'noi gi', 'noi ve gi', 'y chinh', 'dich', 'la gi', 'tai sao', 'vi sao', 'nhu the nao', 'the nao', 'phan tich', 'vi du', 'y tac gia', 'muon noi'))
    return { action: 'ask' };

  if (has(norm, 'xoa ghi chu', 'xoa note', 'xoa cai vua ghi', 'xoa ghi chu cuoi', 'huy ghi chu')) return { action: 'deleteLastNote' };
  if (has(norm, 'doc ghi chu', 'doc lai ghi chu', 'doc note')) return { action: 'readNotes' };
  if (has(norm, 'xem ghi chu', 'mo ghi chu', 'danh sach ghi chu', 'tat ca ghi chu', 'xem note')) return { action: 'showNotes' };
  if (has(norm, 'xuat ghi chu', 'chia se ghi chu', 'gui ghi chu', 'tai ghi chu')) return { action: 'exportNotes' };

  if (has(norm, 'doc to', 'doc trang nay', 'doc trang', 'doc sach', 'doc cho toi', 'doc tiep', 'doc di', 'doc giup')) return { action: 'readAloud' };

  if (has(norm, 'tat nghe', 'tat mic', 'thoi nghe', 'ngung nghe', 'dung nghe', 'tat micro', 'tat nghe lien tuc')) return { action: 'handsOff' };
  if (has(norm, 'dung', 'ngung', 'thoi', 'tat', 'stop', 'im', 'dung lai', 'tam dung')) return { action: 'stop' };

  if (has(norm, 'tu dong cuon', 'tu cuon', 'tu dong luot', 'tu luot', 'cuon tu dong', 'luot tu dong', 'cuon cham', 'luot cham')) return { action: 'autoScroll' };
  if (has(norm, 'nhanh hon', 'nhanh len', 'tang toc')) return { action: 'faster' };
  if (has(norm, 'cham hon', 'cham lai', 'giam toc')) return { action: 'slower' };

  // Đi tới trang cụ thể: "đến trang 25", "trang 25", "mở trang hai mươi"
  const pm = norm.match(/trang (so )?(.+)$/);
  if (pm) {
    const n = parseNumber(pm[2]);
    const digits = /\d/.test(pm[2]);
    if (n != null && (digits || has(norm, 'den', 'toi', 'mo', 'nhay', 've', 'nhay toi', 'so'))) return { action: 'goto', page: n };
  }
  if (has(norm, 'dau sach', 'trang dau', 'trang dau tien', 've dau', 'len dau')) return { action: 'goto', page: 1 };
  if (has(norm, 'cuoi sach', 'trang cuoi', 'xuong cuoi', 've cuoi')) return { action: 'goto', page: -1 };

  if (has(norm, 'trang tiep', 'trang sau', 'trang tiep theo', 'sang trang', 'qua trang', 'lat trang', 'next')) return { action: 'nextPage' };
  if (has(norm, 'trang truoc', 'quay lai trang', 'lui trang', 'lui lai', 'tro lai trang')) return { action: 'prevPage' };

  if (has(norm, 'phong to', 'to len', 'zoom in', 'lon hon', 'chu to')) return { action: 'zoomIn' };
  if (has(norm, 'thu nho', 'nho lai', 'zoom out', 'nho hon', 'chu nho')) return { action: 'zoomOut' };
  if (has(norm, 'vua man hinh', 'co mac dinh', 'binh thuong')) return { action: 'zoomReset' };

  // Đơn vị lướt là 1 trang: "lướt xuống" = 1 trang, "một chút" = 1/4 trang, "nửa trang", "2 trang", "3 lần"
  const times = (() => { const m = norm.match(/(\d+|mot|hai|ba|bon|nam) (lan|cai|nac|trang)/); return m ? parseNumber(m[1]) : 1; })();
  const amount = has(norm, 'chut', 'it', 'xiu', 'ti', 'mot chut', 'mot it') ? 0.25 : has(norm, 'nua trang') ? 0.5 : has(norm, 'nhieu', 'manh') ? 2 : 1;
  if (has(norm, 'xuong', 'cuon xuong', 'luot xuong', 'keo xuong', 'down')) return { action: 'scroll', dir: 1, amount, times };
  // Chỉ nói "lướt" / "cuộn" (không kèm "lên") cũng là lướt xuống
  if (/^(luot|cuon|keo|luot tiep|cuon tiep|tiep)( |$)/.test(norm) && !has(norm, 'len')) return { action: 'scroll', dir: 1, amount, times };
  if (has(norm, 'len', 'cuon len', 'luot len', 'keo len', 'up')) return { action: 'scroll', dir: -1, amount, times };

  if (has(norm, 'che do toi', 'ban dem', 'den toi')) return { action: 'theme', value: 'dark' };
  if (has(norm, 'che do sang', 'ban ngay', 'nen sang')) return { action: 'theme', value: 'light' };

  if (has(norm, 'thu vien', 'dong sach', 've trang chu', 'danh sach sach', 'doi sach')) return { action: 'library' };
  if (has(norm, 'dong', 'an di', 'quay ve')) return { action: 'close' };
  if (has(norm, 'tro giup', 'huong dan', 'giup', 'lam duoc gi', 'noi gi', 'lenh')) return { action: 'help' };
  if (has(norm, 'trang may', 'trang bao nhieu', 'dang o trang', 'dang doc trang')) return { action: 'wherePage' };

  return { action: 'unknown', text: orig };
}

export const HELP = [
  ['Xuống / lướt / lên', 'cuộn đúng 1 trang. "Xuống một chút" = 1/4 trang, "nửa trang", "2 trang"'],
  ['Trang tiếp / trang trước', 'lật sang trang khác'],
  ['Đến trang 25', 'nhảy tới trang bất kỳ; "đầu sách", "cuối sách"'],
  ['Tự động cuộn', 'cuộn chậm liên tục; "nhanh hơn", "chậm hơn", "dừng"'],
  ['Ghi chú + nội dung', 'VD: "Ghi chú ý chính chương này là kiên nhẫn"'],
  ['Ghi chú', 'nói riêng chữ này, app sẽ chờ bạn đọc nội dung'],
  ['Tô đậm đoạn + nội dung', 'VD: "Tô đậm đoạn người đọc kiên nhẫn sẽ hiểu", app tìm đoạn đó trên trang và tô màu'],
  ['Tô đậm đoạn thứ 2 trong trang', 'tô cả đoạn văn theo thứ tự trên trang; "đoạn đầu", "đoạn cuối"'],
  ['Bỏ tô đậm', 'xoá đoạn vừa tô'],
  ['Đánh dấu trang', 'lưu trang hiện tại vào ghi chú'],
  ['Xem ghi chú / đọc ghi chú', 'mở danh sách hoặc nghe lại ghi chú trang này'],
  ['Xoá ghi chú', 'xoá ghi chú vừa tạo'],
  ['Đọc to', 'máy đọc to nội dung từ trang hiện tại; "dừng" để ngừng'],
  ['Phóng to / thu nhỏ', 'đổi cỡ trang; "vừa màn hình" để về mặc định'],
  ['Chế độ tối / chế độ sáng', 'đổi màu nền'],
  ['Đang ở trang mấy', 'hỏi trang hiện tại'],
  ['Hỏi trợ lý AI', 'cần API key Gemini: "tóm tắt trang này", "đoạn 2 nói gì", "giải thích từ …", "tô câu nói về thói quen"'],
  ['Tắt nghe', 'tắt chế độ nghe liên tục (bật bằng nút 🎧)'],
  ['Thư viện', 'quay về danh sách sách'],
];
