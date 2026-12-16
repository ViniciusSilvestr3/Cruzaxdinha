import crypto from 'node:crypto';
import { generate } from './generator.js';
import { approvedBank } from './words.js';

const HAND = 7;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVXZ';
const EXTRA = 'AEIOURSTLNMDPCBG';
const MAX_PLAYERS = 2;

const pid = (token) => crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 10);
const cellsOf = (w) => Array.from({ length: w.a.length }, (_, i) => `${w.r + (w.d === 'D' ? i : 0)},${w.c + (w.d === 'A' ? i : 0)}`);

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

export class Room {
  constructor(data) { Object.assign(this, data); this.sockets = new Map(); this.spectators = new Set(); }

  static build(puz) {
    const sol = {};
    puz.words.forEach((w) => cellsOf(w).forEach((k, i) => { sol[k] = w.a[i]; }));
    const bag = Object.values(sol);
    for (let i = 0; i < 8; i++) bag.push(EXTRA[crypto.randomInt(EXTRA.length)]);
    shuffle(bag);
    return { sol, bag };
  }

  static create(code, puz) {
    const { sol, bag } = Room.build(puz);
    return new Room({ code, puz, sol, bag, drawn: 0, ret: [], board: {}, players: [], turn: 0, mt: -1, score: 0, streak: 0, round: 1, ev: null, created: Date.now(), updated: Date.now() });
  }

  /** Novo tabuleiro na mesma sala: mantém jogadores, pontos e sequência. */
  newRound(puz) {
    const { sol, bag } = Room.build(puz);
    Object.assign(this, { puz, sol, bag, drawn: 0, ret: [], board: {}, mt: -1, ev: null, round: (this.round || 1) + 1 });
    for (const p of this.players) { p.rack = this.draw(HAND); p.pend = {}; }
    this.touch();
  }

  /** Remove o jogador; as letras da mão dele voltam para o saco. */
  leave(token) {
    const i = this.players.findIndex((p) => p.id === pid(token));
    if (i < 0) return false;
    const [p] = this.players.splice(i, 1);
    this.ret.push(...p.rack.filter(Boolean));
    this.sockets.delete(p.id);
    this.touch();
    return true;
  }

  toJSON() {
    const { code, puz, sol, bag, drawn, ret, board, players, turn, mt, score, streak, round, ev, created, updated } = this;
    return { code, puz, sol, bag, drawn, ret, board, players, turn, mt, score, streak, round, ev, created, updated };
  }

  touch() { this.updated = Date.now(); }
  eff() { return this.bag.concat(this.ret); }
  draw(n) { const e = this.eff(), out = []; while (out.length < n && this.drawn < e.length) out.push(e[this.drawn++]); return out; }
  bagLeft() { return Math.max(0, this.eff().length - this.drawn); }
  active() { return this.players.length ? this.players[this.turn % this.players.length] : null; }
  won() { return Object.keys(this.sol).every((k) => this.board[k] === this.sol[k]); }
  player(token) { const id = pid(token); return this.players.find((p) => p.id === id) || null; }

  addPlayer(token, name) {
    const ex = this.player(token);
    if (ex) { ex.name = name; return ex; }
    if (this.players.length >= MAX_PLAYERS) return null;
    const p = { id: pid(token), token: String(token), name, rack: this.draw(HAND), pend: {}, joined: Date.now() };
    this.players.push(p);
    this.touch();
    return p;
  }

  setPend(p, pend) {
    if (this.active() !== p || this.won()) return false;
    if (!pend || typeof pend !== 'object' || Array.isArray(pend)) return false;
    const clean = {}, seen = new Set();
    for (const [k, idx] of Object.entries(pend)) {
      if (!(k in this.sol) || this.board[k] || !Number.isInteger(idx) || idx < 0 || idx >= p.rack.length || !p.rack[idx] || seen.has(idx)) return false;
      seen.add(idx); clean[k] = idx;
    }
    p.pend = clean; this.touch();
    return true;
  }

  pass(p) {
    if (this.active() !== p || this.won()) return false;
    let ok = 0, bad = 0;
    const before = this.puz.words.map((w) => cellsOf(w).every((k) => this.board[k] === this.sol[k]));
    for (const [k, idx] of Object.entries(p.pend)) {
      if (p.rack[idx] === this.sol[k]) { this.board[k] = p.rack[idx]; p.rack[idx] = this.draw(1)[0] || ''; ok++; } else bad++;
    }
    const w = [];
    this.puz.words.forEach((x, i) => { if (!before[i] && cellsOf(x).every((k) => this.board[k] === this.sol[k])) w.push(i); });
    const perfect = bad === 0 && ok > 0;
    const pts = ok * 10 + w.length * 50 + (perfect ? this.streak * 5 : 0);
    this.streak = perfect ? this.streak + 1 : 0;
    this.score += pts;
    this.ev = { by: p.id, ok, bad, pts, w, t: Date.now() };
    p.pend = {};
    this.turn++;
    this.touch();
    return true;
  }

  mulligan(p, idxs) {
    if (this.active() !== p || this.won() || this.mt === this.turn || !Array.isArray(idxs)) return { ok: false };
    const sel = [...new Set(idxs)].filter((i) => Number.isInteger(i) && i >= 0 && i < p.rack.length && p.rack[i] && !Object.values(p.pend).includes(i));
    if (!sel.length) return { ok: false };
    const back = [];
    for (const i of sel) {
      const n = this.draw(1)[0];
      if (n === undefined) break;
      back.push(p.rack[i]); p.rack[i] = n;
    }
    if (!back.length) return { ok: false };
    this.ret.push(...back);
    this.mt = this.turn; this.touch();
    return { ok: true, n: back.length };
  }

  clientPuzzle() {
    const letters = Object.keys(this.sol);
    const clues = this.puz.words.map((w) => ({ r: w.d === 'A' ? w.r : w.r - 1, c: w.d === 'A' ? w.c - 1 : w.c, d: w.d, q: w.q, n: w.a.length }));
    const words = this.puz.words.map((w) => ({ d: w.d, q: w.q, n: w.a.length, cells: cellsOf(w) }));
    return { R: this.puz.R, C: this.puz.C, letters, clues, words };
  }

  viewFor(p) {
    const act = this.active();
    const order = this.players.map((x, i) => ({
      id: x.id, name: x.name, kind: i === 1 ? 'dog' : 'cat', connected: (this.sockets.get(x.id)?.size || 0) > 0,
      rackCount: x.rack.filter(Boolean).length,
      pend: act === x ? Object.fromEntries(Object.entries(x.pend).map(([k, i2]) => [k, x.rack[i2]])) : {},
    }));
    return {
      t: 'state', code: this.code, round: this.round || 1, you: p?.id || null, turn: act?.id || null, order, board: this.board, score: this.score, streak: this.streak,
      bagLeft: this.bagLeft(), mulUsed: this.mt === this.turn, won: this.won(), ev: this.ev,
      rack: p ? p.rack : [], mypend: p ? p.pend : {},
    };
  }
}

export class Rooms {
  constructor(db) { this.db = db; this.map = new Map(); this.timers = new Map(); this.load(); }

  load() {
    const rows = this.db.prepare('SELECT json FROM rooms').all();
    for (const r of rows) { try { const room = new Room(JSON.parse(r.json)); this.map.set(room.code, room); } catch { /* ignora */ } }
  }
  get(code) { return this.map.get(String(code).toUpperCase()) || null; }

  create(opts = {}) {
    const bank = approvedBank(this.db);
    const puz = generate(bank, opts);
    if (!puz) return { error: `O banco tem poucas palavras (${bank.size}). Cadastre mais pela API.` };
    let code;
    do { code = Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join(''); } while (this.map.has(code));
    const room = Room.create(code, puz);
    this.map.set(code, room);
    this.save(room);
    return { room };
  }

  /** Gera outro tabuleiro para a sala, evitando repetir as palavras do anterior quando o banco permite. */
  newRound(room, opts = {}) {
    const bank = approvedBank(this.db);
    const prev = new Set(room.puz.words.map((w) => w.a));
    const fresh = new Map([...bank].filter(([a]) => !prev.has(a)));
    const puz = generate(fresh.size >= 40 ? fresh : bank, opts);
    if (!puz) return { error: `O banco tem poucas palavras (${bank.size}). Cadastre mais pela API.` };
    room.newRound(puz);
    return { ok: true };
  }

  removeIfEmpty(room) {
    if (room.players.length || room.spectators.size) return false;
    this.map.delete(room.code);
    this.db.prepare('DELETE FROM rooms WHERE code = ?').run(room.code);
    return true;
  }

  save(room) {
    if (this.timers.has(room.code)) return;
    this.timers.set(room.code, setTimeout(() => {
      this.timers.delete(room.code);
      this.db.prepare('INSERT INTO rooms(code, json, updated) VALUES (?,?,?) ON CONFLICT(code) DO UPDATE SET json=excluded.json, updated=excluded.updated')
        .run(room.code, JSON.stringify(room), room.updated);
    }, 400));
  }

  cleanup(maxAgeMs = 7 * 24 * 3600 * 1000) {
    const limit = Date.now() - maxAgeMs;
    for (const [code, room] of this.map) {
      if (room.updated < limit && !room.sockets.size) { this.map.delete(code); this.db.prepare('DELETE FROM rooms WHERE code = ?').run(code); }
    }
  }

  broadcast(room) {
    const send = (ws, p) => { if (ws.readyState === 1) ws.send(JSON.stringify(room.viewFor(p))); };
    for (const p of room.players) for (const ws of room.sockets.get(p.id) || []) send(ws, p);
    for (const ws of room.spectators) send(ws, null);
    this.save(room);
  }
}
