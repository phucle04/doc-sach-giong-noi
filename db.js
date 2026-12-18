// Lưu sách, ghi chú trong IndexedDB ngay trên điện thoại.
const DB_NAME = 'docsach';
let dbp;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(DB_NAME, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('books', { keyPath: 'id' });
      db.createObjectStore('files', { keyPath: 'id' });
      const notes = db.createObjectStore('notes', { keyPath: 'id' });
      notes.createIndex('bookId', 'bookId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
// Dự phòng: nếu trình duyệt chặn IndexedDB thì giữ tạm trong bộ nhớ (mất khi đóng trang).
const mem = { books: new Map(), files: new Map(), notes: new Map() };
let memOnly = false;
function memStore(name) {
  const m = mem[name];
  const r = v => ({ result: v });
  return {
    getAll: () => r([...m.values()]),
    get: id => r(m.get(id)),
    put: v => { m.set(v.id, v); return r(v.id); },
    delete: id => { m.delete(id); return r(undefined); },
    index: () => ({ getAll: key => r([...m.values()].filter(v => v.bookId === key)) }),
  };
}
export const isMemoryOnly = () => memOnly;
function tx(store, mode, fn) {
  if (memOnly) return Promise.resolve(fn(memStore(store))).then(x => x && 'result' in x ? x.result : x);
  return open().catch(() => { memOnly = true; return null; }).then(db => db ? new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : r);
    t.onerror = () => reject(t.error);
  }) : tx(store, mode, fn));
}
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export const db = {
  allBooks: () => tx('books', 'readonly', s => s.getAll()),
  getBook: id => tx('books', 'readonly', s => s.get(id)),
  putBook: b => tx('books', 'readwrite', s => s.put(b)),
  getFile: id => tx('files', 'readonly', s => s.get(id)),
  putFile: f => tx('files', 'readwrite', s => s.put(f)),
  async deleteBook(id) {
    const notes = await db.notesOf(id);
    await tx('notes', 'readwrite', s => notes.forEach(n => s.delete(n.id)));
    await tx('files', 'readwrite', s => s.delete(id));
    await tx('books', 'readwrite', s => s.delete(id));
  },
  notesOf: bookId => tx('notes', 'readonly', s => s.index('bookId').getAll(bookId)),
  putNote: n => tx('notes', 'readwrite', s => s.put(n)),
  deleteNote: id => tx('notes', 'readwrite', s => s.delete(id)),
};
