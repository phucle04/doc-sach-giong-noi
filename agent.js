// Trợ lý AI (Google Gemini, gói miễn phí): hiểu câu nói tự do kèm nội dung trang đang đọc,
// trả lời bằng tiếng Việt và/hoặc trả về các thao tác để app thực hiện.
// Gọi thẳng REST API của Gemini từ trình duyệt bằng key của chính người dùng (chỉ lưu trên máy họ).

export const MODELS = {
  'gemini-3.8-flash': 'Gemini 3.8 Flash (mặc định)',
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash-Lite (nhanh, nhiều lượt free hơn)',
  'gemini-flash-latest': 'Gemini Flash mới nhất (tự cập nhật)',
};
export const DEFAULT_MODEL = 'gemini-3.8-flash';

const SYSTEM = `Bạn là trợ lý đọc sách tích hợp trong một ứng dụng đọc PDF trên điện thoại, người dùng điều khiển bằng giọng nói tiếng Việt.
Mỗi lượt bạn nhận: câu người dùng vừa nói (đã chuyển giọng nói thành chữ, có thể sai chính tả hoặc thiếu dấu), tên sách, số trang hiện tại, chữ của trang đang đọc và trang kế tiếp (đã chia đoạn, đánh số), các ghi chú đã có.

Nhiệm vụ: hiểu ý người dùng rồi trả về JSON gồm:
- "reply": câu trả lời ngắn gọn bằng tiếng Việt, sẽ được đọc to, nên viết như văn nói, không dùng markdown, không liệt kê ký hiệu. Tối đa khoảng 3 câu, trừ khi người dùng yêu cầu tóm tắt hay giải thích chi tiết. Để trống nếu chỉ cần làm thao tác.
- "actions": danh sách thao tác app sẽ làm theo thứ tự. Mỗi thao tác có đủ các trường type, page, text, amount (trường không dùng thì để page 0, text "", amount 0):
  - goto_page: đến trang "page".
  - scroll: lướt; amount là số trang, dương là xuống, âm là lên (0.25 là một chút).
  - highlight_text: tô màu một đoạn trên trang "page". "text" phải chép NGUYÊN VĂN một đoạn liên tục có trong chữ của trang (không sửa, không tóm tắt), đủ dài để xác định đúng chỗ.
  - add_note: ghi chú cho trang "page" với nội dung "text" (có thể là ý chính bạn tự tóm tắt nếu người dùng yêu cầu).
  - bookmark: đánh dấu trang "page".
  - read_aloud: đọc to sách từ trang "page".
  - stop: dừng đọc to hoặc dừng tự cuộn.
Chỉ trả thao tác khi người dùng muốn app làm gì đó. Câu hỏi về nội dung (tóm tắt, giải thích, ý nghĩa, dịch, hỏi đáp) thì trả lời trong "reply", dựa trên chữ của trang; nếu trang không đủ thông tin thì nói rõ. Khi người dùng nói "đoạn này", "câu này", "ở đây" mà không rõ, hiểu là phần đang đọc ở trang hiện tại.`;

const SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['goto_page', 'scroll', 'highlight_text', 'add_note', 'bookmark', 'read_aloud', 'stop'] },
          page: { type: 'integer' },
          text: { type: 'string' },
          amount: { type: 'number' },
        },
        required: ['type', 'page', 'text', 'amount'],
        additionalProperties: false,
      },
    },
  },
  required: ['reply', 'actions'],
  additionalProperties: false,
};

const history = []; // vài lượt hỏi đáp gần nhất để giữ ngữ cảnh hội thoại
export function resetHistory() { history.length = 0; }

function pageBlock(num, paras) {
  if (!paras) return '';
  if (!paras.length) return `<trang so="${num}">(trang không có chữ, có thể là ảnh scan)</trang>`;
  return `<trang so="${num}">\n` + paras.map((p, i) => `[Đoạn ${i + 1}] ${p}`).join('\n') + '\n</trang>';
}

const TIMEOUT_MS = 30000;
class AgentError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

function parseJson(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return null;
}

export async function askAgent({ apiKey, model, utterance, book, page, pageCount, pages, notes }) {
  const ctx = [
    `Sách: ${book}`,
    `Đang ở trang ${page} trên tổng ${pageCount} trang.`,
    ...pages.map(p => pageBlock(p.num, p.paras)),
    notes.length ? 'Ghi chú đã có:\n' + notes.map(n => `- Trang ${n.page}: ${n.text}`).join('\n') : 'Chưa có ghi chú.',
    `\nNgười dùng nói: "${utterance}"`,
  ].join('\n\n');

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [...history, { role: 'user', parts: [{ text: ctx }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseJsonSchema: SCHEMA,
      maxOutputTokens: 4000,
      // Câu lệnh đọc sách không cần suy nghĩ sâu: giảm mức "thinking" để trả lời nhanh
      thinkingConfig: { thinkingLevel: 'low' },
    },
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const send = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    } catch (e) {
      throw new AgentError(e?.name === 'AbortError' ? 'timeout' : 'network', e?.name === 'AbortError' ? -1 : 0);
    } finally { clearTimeout(timer); }
  };
  let { res, data } = await send();
  // Model không nhận cấu hình thinking (đời cũ) thì gửi lại không kèm
  if (res.status === 400 && /thinking/i.test(data?.error?.message || '')) {
    delete body.generationConfig.thinkingConfig;
    ({ res, data } = await send());
  }
  if (!res.ok) throw new AgentError(data?.error?.message || res.statusText, res.status);

  const cand = data.candidates?.[0];
  if (!cand) return { reply: 'Gemini không trả lời yêu cầu này.', actions: [] };
  if (cand.finishReason === 'SAFETY' || cand.finishReason === 'PROHIBITED_CONTENT') return { reply: 'Xin lỗi, mình không trả lời được yêu cầu này.', actions: [] };
  const text = (cand.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
  const out = parseJson(text);
  if (!out || typeof out.reply !== 'string' || !Array.isArray(out.actions)) {
    if (cand.finishReason === 'MAX_TOKENS') return { reply: 'Câu trả lời quá dài, bạn hỏi ngắn hơn nhé.', actions: [] };
    return { reply: 'Mình chưa hiểu, bạn nói lại nhé.', actions: [] };
  }

  // Lưu ngữ cảnh gọn (không lưu lại toàn bộ chữ trang để tiết kiệm)
  history.push({ role: 'user', parts: [{ text: `(Trang ${page}) Người dùng nói: "${utterance}"` }] });
  history.push({ role: 'model', parts: [{ text: JSON.stringify(out) }] });
  while (history.length > 8) history.splice(0, 2);
  return out;
}

export function describeError(err) {
  const s = err?.status, m = String(err?.message || '');
  if (s === 0) return 'Không kết nối được tới Gemini, kiểm tra mạng nhé.';
  if (s === -1) return 'Gemini trả lời quá lâu (hơn 30 giây). Thử lại, hoặc chọn model Flash-Lite trong Tuỳ chọn cho nhanh hơn.';
  if (/API key not valid|API_KEY_INVALID/i.test(m) || s === 401) return 'API key Gemini không đúng, bạn kiểm tra lại trong Tuỳ chọn nhé.';
  if (s === 403) return 'Key này chưa được phép dùng Gemini API (bật API trong Google AI Studio).';
  if (s === 404) return 'Không tìm thấy model này, bạn chọn model khác trong Tuỳ chọn.';
  if (s === 429) return 'Hết lượt miễn phí tạm thời (giới hạn theo phút hoặc theo ngày). Đợi một lúc rồi thử lại, hoặc chọn Flash-Lite.';
  if (s >= 500) return 'Gemini đang quá tải, thử lại sau ít phút.';
  return 'Gemini báo lỗi: ' + m.slice(0, 140);
}
