import Database from 'better-sqlite3';

export function openDb(path) {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS words (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      answer TEXT NOT NULL,
      clue TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'approved',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(answer, clue)
    );
    CREATE INDEX IF NOT EXISTS idx_words_status ON words(status);
    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      updated INTEGER NOT NULL
    );
  `);
  return db;
}

export const MIN_LEN = 3;
export const MAX_LEN = 8;
export const MAX_CLUE = 60;

const strip = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

/** Valida e normaliza um item {answer, clue}. */
export function validateItem(item) {
  if (!item || typeof item !== 'object') return { ok: false, reason: 'item inválido' };
  const answer = strip(item.answer).trim();
  if (!new RegExp(`^[A-Z]{${MIN_LEN},${MAX_LEN}}$`).test(answer))
    return { ok: false, reason: `resposta deve ter ${MIN_LEN} a ${MAX_LEN} letras, sem espaços, hífens ou números` };
  const clue = String(item.clue ?? '').replace(/\s+/g, ' ').trim();
  if (clue.length < 3 || clue.length > MAX_CLUE)
    return { ok: false, reason: `dica deve ter 3 a ${MAX_CLUE} caracteres` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f<>]/.test(clue)) return { ok: false, reason: 'dica tem caracteres não permitidos' };
  if (strip(clue).includes(answer)) return { ok: false, reason: 'a dica contém a própria resposta' };
  return { ok: true, answer, clue };
}

export function insertWords(db, items, status = 'approved') {
  const ins = db.prepare('INSERT OR IGNORE INTO words(answer, clue, status) VALUES (?,?,?)');
  const inserted = [];
  const rejected = [];
  let duplicates = 0;
  db.transaction(() => {
    items.forEach((raw, i) => {
      const v = validateItem(raw);
      if (!v.ok) { rejected.push({ index: i, item: raw, reason: v.reason }); return; }
      const st = raw.status === 'pending' || raw.status === 'approved' ? raw.status : status;
      const r = ins.run(v.answer, v.clue, st);
      if (r.changes) inserted.push({ id: Number(r.lastInsertRowid), answer: v.answer, clue: v.clue, status: st });
      else duplicates++;
    });
  })();
  return { inserted: inserted.length, duplicates, rejected, items: inserted };
}

export function listWords(db, { status, q, limit = 100, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (q) { where.push('(answer LIKE ? OR clue LIKE ?)'); args.push(`%${strip(q)}%`, `%${q}%`); }
  const sql = `SELECT id, answer, clue, status, created_at FROM words ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ? OFFSET ?`;
  return db.prepare(sql).all(...args, Math.min(+limit || 100, 1000), +offset || 0);
}

export function approvedBank(db) {
  const rows = db.prepare("SELECT answer, clue FROM words WHERE status = 'approved'").all();
  const by = new Map();
  for (const r of rows) { if (!by.has(r.answer)) by.set(r.answer, []); by.get(r.answer).push(r.clue); }
  return by; // Map<answer, clue[]>
}

export function stats(db) {
  const rows = db.prepare('SELECT status, COUNT(*) n, COUNT(DISTINCT answer) a FROM words GROUP BY status').all();
  const out = { approved: 0, pending: 0, rejected: 0, distinctApproved: 0 };
  for (const r of rows) { out[r.status] = r.n; if (r.status === 'approved') out.distinctApproved = r.a; }
  return out;
}
