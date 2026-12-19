import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { openDb, insertWords, listWords, stats, validateItem } from './lib/words.js';
import { Rooms } from './lib/rooms.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || '';
const AUTO_APPROVE = (process.env.AUTO_APPROVE ?? 'true') !== 'false';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'cruzadas.db');
const MAX_ROOMS = +process.env.MAX_ROOMS || 500;

export const db = openDb(DB_PATH);

// Se o banco estiver vazio, carrega as palavras iniciais automaticamente.
try {
  if (stats(db).approved === 0) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'seed-words.json'), 'utf-8'));
    const r = insertWords(db, seed, 'approved');
    console.log(`Banco vazio: carreguei ${r.inserted} palavras iniciais.`);
  }
} catch (e) { console.warn('Não consegui carregar as palavras iniciais:', e.message); }
export const rooms = new Rooms(db);
setInterval(() => rooms.cleanup(), 3600 * 1000).unref();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// ---------- API de palavras (protegida por chave) ----------
function auth(req, res, next) {
  if (!API_KEY) return res.status(503).json({ error: 'API_KEY não configurada no servidor' });
  const got = Buffer.from(String(req.get('x-api-key') || ''));
  const want = Buffer.from(API_KEY);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(401).json({ error: 'chave inválida' });
  next();
}

app.get('/api/stats', (_req, res) => res.json({ words: stats(db), rooms: rooms.map.size }));

app.post('/api/words', auth, (req, res) => {
  const items = Array.isArray(req.body) ? req.body : req.body?.words;
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'envie uma lista: [{"answer":"CARTA","clue":"..."}]' });
  if (items.length > 2000) return res.status(413).json({ error: 'máximo de 2000 itens por envio' });
  res.json(insertWords(db, items, AUTO_APPROVE ? 'approved' : 'pending'));
});
app.get('/api/words', auth, (req, res) => res.json(listWords(db, req.query)));
app.patch('/api/words/:id', auth, (req, res) => {
  const row = db.prepare('SELECT * FROM words WHERE id = ?').get(+req.params.id);
  if (!row) return res.status(404).json({ error: 'não encontrada' });
  const answer = req.body.answer ?? row.answer, clue = req.body.clue ?? row.clue, status = req.body.status ?? row.status;
  if (!['approved', 'pending', 'rejected'].includes(status)) return res.status(400).json({ error: 'status inválido' });
  const v = validateItem({ answer, clue });
  if (!v.ok) return res.status(400).json({ error: v.reason });
  try { db.prepare('UPDATE words SET answer=?, clue=?, status=? WHERE id=?').run(v.answer, v.clue, status, row.id); }
  catch { return res.status(409).json({ error: 'já existe essa combinação' }); }
  res.json({ id: row.id, answer: v.answer, clue: v.clue, status });
});
app.post('/api/words/approve-pending', auth, (_req, res) => res.json({ approved: db.prepare("UPDATE words SET status='approved' WHERE status='pending'").run().changes }));
app.delete('/api/words/:id', auth, (req, res) => res.json({ deleted: db.prepare('DELETE FROM words WHERE id = ?').run(+req.params.id).changes }));

app.use(express.static(path.join(__dirname, 'public')));

// ---------- WebSocket (salas) ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 14);
const validToken = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(t);
const validCode = (c) => typeof c === 'string' && /^[A-Za-z]{4}$/.test(c);

const note = (room, p, msg) => { for (const s of room.sockets.get(p.id) || []) if (s.readyState === 1) s.send(JSON.stringify({ t: 'note', msg })); };
const joinedMsg = (room, p) => JSON.stringify({ t: 'joined', code: room.code, you: p?.id || null, round: room.round || 1, rev: room.rev || 0, phase: room.phase || 0, puz: room.clientPuzzle() });

function attach(ws, room, token, name) {
  const p = room.addPlayer(token, name);
  ws.ctx = { room, player: p };
  if (p) { if (!room.sockets.has(p.id)) room.sockets.set(p.id, new Set()); room.sockets.get(p.id).add(ws); }
  else room.spectators.add(ws);
  ws.send(joinedMsg(room, p));
  rooms.broadcast(room);
}

wss.on('connection', (ws) => {
  ws.ctx = { room: null, player: null };
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  let bucket = 0;
  const refill = setInterval(() => { bucket = 0; }, 1000);

  ws.on('message', (raw) => {
    if (++bucket > 40) return;
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const err = (msg) => ws.send(JSON.stringify({ t: 'error', msg }));
    const { room, player } = ws.ctx;

    if (m.t === 'create' || m.t === 'join') {
      if (room) return;
      const name = cleanName(m.name), token = m.token;
      if (!name) return err('Escolha um apelido.');
      if (!validToken(token)) return err('Identificador inválido.');
      let r;
      if (m.t === 'create') {
        if (rooms.map.size >= MAX_ROOMS) return err('Servidor cheio, tente mais tarde.');
        const res = rooms.create(['squad', 'coop'].includes(m.mode) ? m.mode : 'duo');
        if (res.error) return err(res.error);
        r = res.room;
      } else {
        if (!validCode(m.code)) return err('O código tem 4 letras.');
        r = rooms.get(m.code);
        if (!r) return err('Sala não encontrada.');
      }
      return attach(ws, r, token, name);
    }
    if (!room) return;
    if (m.t === 'pend' && player) { if (room.setPend(player, m.pend)) rooms.broadcast(room); else ws.send(JSON.stringify(room.viewFor(player))); }
    else if (m.t === 'again' && player) {
      if (room.isCoop()) {
        const r = rooms.coopAdvance(room, m.how);
        if (r.error) return err(r.error);
      } else {
        if (!room.won()) return;
        const r = rooms.newRound(room);
        if (r.error) return err(r.error);
      }
      for (const p of room.players) for (const s of room.sockets.get(p.id) || []) if (s.readyState === 1) s.send(joinedMsg(room, p));
      for (const s of room.spectators) if (s.readyState === 1) s.send(joinedMsg(room, null));
      rooms.broadcast(room);
    } else if (m.t === 'revive' && player) {
      const r = room.revive(player, m.target, m.idx);
      if (!r.ok) return err(r.reason);
      note(room, player, `💖 Você ressuscitou ${r.target.name} e agora tem ${r.cap} espaços na mão.`);
      note(room, r.target, `💖 ${player.name} ressuscitou você!`);
      rooms.broadcast(room);
    } else if (m.t === 'trade' && player) {
      const r = room.trade(player, m.target, m.give, m.take);
      if (!r.ok) return err(r.reason);
      note(room, player, `🔁 Você deu ${r.gave} e pegou ${r.got} de ${r.with.name}.`);
      note(room, r.with, `🔁 ${player.name} trocou: deu ${r.gave} e pegou o seu ${r.got}.`);
      rooms.broadcast(room);
    } else if (m.t === 'leave') {
      if (player) { room.sockets.get(player.id)?.delete(ws); if (!room.sockets.get(player.id)?.size) room.sockets.delete(player.id); room.leave(player.token); }
      else room.spectators.delete(ws);
      ws.ctx = { room: null, player: null };
      if (!rooms.removeIfEmpty(room)) rooms.broadcast(room);
      ws.send(JSON.stringify({ t: 'left' }));
    }
    else if (m.t === 'pass' && player) { if (room.pass(player)) rooms.broadcast(room); else err(room.won() ? 'A cruzada já foi completada.' : 'Não é a sua vez.'); }
    else if (m.t === 'mul' && player) {
      const r = room.mulligan(player, m.idxs);
      if (r.ok) { ws.send(JSON.stringify({ t: 'swapped', n: r.n, wanted: r.wanted })); rooms.broadcast(room); } else err(r.reason);
    }
  });

  ws.on('close', () => {
    clearInterval(refill);
    const { room, player } = ws.ctx;
    if (!room) return;
    if (player) { const s = room.sockets.get(player.id); s?.delete(ws); if (!s?.size) room.sockets.delete(player.id); } else room.spectators.delete(ws);
    rooms.broadcast(room);
  });
});

setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 30000).unref();

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`CruzaXdinha em http://localhost:${PORT}  (palavras: ${JSON.stringify(stats(db))})`));
}
export { server };
