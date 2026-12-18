// Trợ lý Claude: hiểu câu nói tự do kèm nội dung trang đang đọc,
// trả lời bằng tiếng Việt và/hoặc trả về các thao tác để app thực hiện.
import Anthropic from './lib/anthropic-sdk.js';

export const MODELS = {
  'claude-opus-5-5': 'Opus 5.5 (thông minh nhất)',
  'claude-haiku-5-5': 'Haiku 5.5 (nhanh, rẻ)',
};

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

let client = null, clientKey = '';
function getClient(apiKey) {
  if (!client || clientKey !== apiKey) {
    // Key do chính người dùng dán vào và chỉ lưu trên máy của họ.
    client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1 });
    clientKey = apiKey;
  }
  return client;
}

const history = []; // vài lượt hỏi đáp gần nhất để giữ ngữ cảnh hội thoại

export function resetHistory() { history.length = 0; }

function pageBlock(num, paras) {
  if (!paras) return '';
  if (!paras.length) return `<trang so="${num}">(trang không có chữ, có thể là ảnh scan)</trang>`;
  return `<trang so="${num}">\n` + paras.map((p, i) => `[Đoạn ${i + 1}] ${p}`).join('\n') + '\n</trang>';
}

export async function askAgent({ apiKey, model, utterance, book, page, pageCount, pages, notes }) {
  const ctx = [
    `Sách: ${book}`,
    `Đang ở trang ${page} trên tổng ${pageCount} trang.`,
    ...pages.map(p => pageBlock(p.num, p.paras)),
    notes.length ? 'Ghi chú đã có:\n' + notes.map(n => `- Trang ${n.page}: ${n.text}`).join('\n') : 'Chưa có ghi chú.',
    `\nNgười dùng nói: "${utterance}"`,
  ].join('\n\n');

  const messages = [...history, { role: 'user', content: ctx }];
  const params = {
    model,
    max_tokens: 4000,
    system: SYSTEM,
    messages,
    output_config: { format: { type: 'json_schema', schema: SCHEMA }, effort: 'low' },
  };
  const c = getClient(apiKey);
  let res;
  if (model === 'claude-opus-5-5') {
    // Nếu bị bộ lọc an toàn từ chối, máy chủ tự chuyển sang model dự phòng
    res = await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  } else {
    res = await c.messages.create(params);
  }
  if (res.stop_reason === 'refusal') return { reply: 'Xin lỗi, mình không trả lời được yêu cầu này.', actions: [] };
  if (res.stop_reason === 'max_tokens') return { reply: 'Câu trả lời quá dài, bạn hỏi ngắn hơn nhé.', actions: [] };
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { return { reply: 'Mình chưa hiểu, bạn nói lại nhé.', actions: [] }; }
  if (typeof out.reply !== 'string' || !Array.isArray(out.actions)) return { reply: 'Mình chưa hiểu, bạn nói lại nhé.', actions: [] };

  // Lưu ngữ cảnh gọn (không lưu lại toàn bộ chữ trang để tiết kiệm)
  history.push({ role: 'user', content: `(Trang ${page}) Người dùng nói: "${utterance}"` });
  history.push({ role: 'assistant', content: JSON.stringify(out) });
  while (history.length > 8) history.splice(0, 2);
  // Lượt đầu của lịch sử phải là user; ngữ cảnh trang luôn nằm ở lượt cuối
  return out;
}

export function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'API key không đúng, bạn kiểm tra lại trong Tuỳ chọn nhé.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'API key này chưa có quyền dùng model đã chọn.';
  if (err instanceof Anthropic.RateLimitError) return 'Đang gửi quá nhiều, đợi một chút rồi thử lại.';
  if (err instanceof Anthropic.BadRequestError) return 'Yêu cầu bị từ chối: ' + (err.message || '').slice(0, 120);
  if (err instanceof Anthropic.APIConnectionError) return 'Không kết nối được tới Claude, kiểm tra mạng nhé.';
  if (err instanceof Anthropic.APIError) return 'Claude đang lỗi (' + (err.status || '?') + '), thử lại sau.';
  return 'Có lỗi khi hỏi Claude.';
}
