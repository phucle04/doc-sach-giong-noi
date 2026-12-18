# Đọc Sách Giọng Nói

PWA đọc sách PDF trên điện thoại, điều khiển bằng giọng nói tiếng Việt.

- Tải file PDF lên, đọc dạng cuộn dọc, app nhớ trang đang đọc.
- Bấm nút mic và nói: "lướt xuống", "trang tiếp", "đến trang 25", "tự động cuộn", "dừng",
  "ghi chú <nội dung>", "đánh dấu trang", "xem ghi chú", "đọc to", "phóng to", "chế độ tối"…
- Sách và ghi chú lưu ngay trong máy (IndexedDB), không gửi lên đâu cả.
- Nhận giọng nói dùng Web Speech API của trình duyệt (Chrome Android, Safari iOS).

Thư viện hiển thị PDF: [PDF.js](https://github.com/mozilla/pdf.js) (Apache-2.0), nằm trong `lib/`.
