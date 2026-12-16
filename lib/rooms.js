import crypto from 'node:crypto';
import { generate } from './generator.js';
import { approvedBank } from './words.js';

const HAND = 7;
// Tempo de cada turno (o servidor é quem manda, para ninguém "sequestrar" a partida).
const TURN_MS = Math.round((Number(process.env.TURN_SECONDS) || 90) * 1000);
// Depois de 2 turnos seguidos estourados, o jogador é tratado como ausente e o turno dele dura menos.
const AFK_MS = Math.round((Number(process.env.AFK_SECONDS) || 20) * 1000);
const HAND_BONUS = 30; // estrelas por gastar toda a mão num turno (todas certas)
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVXZ';
const EXTRA = 'AEIOURSTLNMDPCBG';
export const KINDS = ['cat', 'dog', 'bunny', 'bear'];
// duo = 2 jogadores, tabuleiro 10×8; squad = 2 a 4 jogadores, tabuleiro maior 13×9
export const GEN = {
  duo: { R: 10, C: 8, minLetters: 36, tries: 120, max: 2, decoys: 8 },
  squad: { R: 13, C: 9, minLetters: 58, tries: 80, max: 4, decoys: 14 },
};

const pid = (token) => crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 10);
const cellsOf = (w) => Array.from({ length: w.a.length }, (_, i) => `${w.r + (w.d === 'D' ? i : 0)},${w.c + (w.d === 'A' ? i : 0)}`);

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

export class Room {
  constructor(data) { Object.assign(this, data); this.mode = this.mode || 'duo'; this.max = this.max || GEN[this.mode].max; this.sockets = new Map(); this.spectators = new Set(); }

  static build(puz, decoys = 8) {
    const sol = {};
    puz.words.forEach((w) => cellsOf(w).forEach((k, i) => { sol[k] = w.a[i]; }));
    const bag = Object.values(sol);
    for (let i = 0; i < decoys; i++) bag.push(EXTRA[crypto.randomInt(EXTRA.length)]);
    shuffle(bag);
    return { sol, bag };
  }

  static create(code, puz, mode = 'duo') {
    const { sol, bag } = Room.build(puz, GEN[mode].decoys);
    return new Room({ code, puz, sol, bag, mode, max: GEN[mode].max, drawn: 0, ret: [], board: {}, players: [], turn: 0, mt: -1, score: 0, streak: 0, round: 1, ev: null, created: Date.now(), updated: Date.now() });
  }

  /** Novo tabuleiro na mesma sala: mantém jogadores, pontos e sequência. */
  newRound(puz) {
    const { sol, bag } = Room.build(puz, GEN[this.mode].decoys);
    // Cada rodada começa do zero: estrelas e sequência de todos voltam a 0.
    Object.assign(this, { puz, sol, bag, drawn: 0, ret: [], board: {}, mt: -1, ev: null, final: null, score: 0, streak: 0, round: (this.round || 1) + 1 });
    for (const p of this.players) { p.rack = this.draw(HAND); p.pend = {}; p.pts = 0; p.misses = 0; }
    this.armTimer();
    this.touch();
  }

  /** Remove o jogador; as letras da mão dele voltam para o saco. */
  leave(token) {
    const i = this.players.findIndex((p) => p.id === pid(token));
    if (i < 0) return false;
    const [p] = this.players.splice(i, 1);
    this.ret.push(...p.rack.filter(Boolean));
    this.sockets.delete(p.id);
    this.armTimer();
    this.touch();
    return true;
  }

  toJSON() {
    const { code, puz, sol, bag, drawn, ret, board, players, turn, mt, score, streak, round, ev, created, updated, mode, max, final } = this;
    return { code, puz, sol, bag, drawn, ret, board, players, turn, mt, score, streak, round, ev, created, updated, mode, max, final };
  }

  touch() { this.updated = Date.now(); }

  /** Define o prazo do turno atual. Sem timer com 1 jogador só ou com a partida terminada. */
  armTimer() {
    const act = this.active();
    if (!act || this.players.length < 2 || this.won()) { this.deadline = null; return; }
    this.turnMs = (act.misses || 0) >= 2 ? AFK_MS : TURN_MS;
    this.deadline = Date.now() + this.turnMs;
  }

  /** Tempo esgotado: a vez passa, as letras ainda não confirmadas voltam para a mão. */
  timeout() {
    const p = this.active();
    if (!p || this.won() || this.players.length < 2) return false;
    p.pend = {}; p.misses = (p.misses || 0) + 1; this.streak = 0;
    this.ev = { by: p.id, ok: 0, bad: 0, pts: 0, w: [], hand: 0, timeout: true, t: Date.now() };
    this.turn++; this.armTimer(); this.touch();
    return true;
  }
  eff() { return this.bag.concat(this.ret); }
  draw(n) { const e = this.eff(), out = []; while (out.length < n && this.drawn < e.length) out.push(e[this.drawn++]); return out; }
  bagLeft() { return Math.max(0, this.eff().length - this.drawn); }
  active() { return this.players.length ? this.players[this.turn % this.players.length] : null; }
  won() { return Object.keys(this.sol).every((k) => this.board[k] === this.sol[k]); }
  player(token) { const id = pid(token); return this.players.find((p) => p.id === id) || null; }

  addPlayer(token, name) {
    const ex = this.player(token);
    if (ex) { ex.name = name; return ex; }
    if (this.players.length >= this.max) return null;
    const used = new Set(this.players.map((x) => x.kind));
    const p = { id: pid(token), token: String(token), name, kind: KINDS.find((k) => !used.has(k)) || 'cat', pts: 0, rack: this.draw(HAND), pend: {}, joined: Date.now() };
    this.players.push(p);
    if (!this.deadline) this.armTimer();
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
    p.pend = clean; p.misses = 0; this.touch();
    return true;
  }

  pass(p) {
    if (this.active() !== p || this.won()) return false;
    let ok = 0, bad = 0;
    const held = p.rack.filter(Boolean).length;
    const before = this.puz.words.map((w) => cellsOf(w).every((k) => this.board[k] === this.sol[k]));
    for (const [k, idx] of Object.entries(p.pend)) {
      if (p.rack[idx] === this.sol[k]) { this.board[k] = p.rack[idx]; p.rack[idx] = this.draw(1)[0] || ''; ok++; } else bad++;
    }
    const w = [];
    this.puz.words.forEach((x, i) => { if (!before[i] && cellsOf(x).every((k) => this.board[k] === this.sol[k])) w.push(i); });
    const perfect = bad === 0 && ok > 0;
    const hand = perfect && ok === held && ok >= 3 ? HAND_BONUS : 0; // "mão limpa"
    const pts = ok * 10 + w.length * 50 + hand + (perfect ? this.streak * 5 : 0);
    this.streak = perfect ? this.streak + 1 : 0;
    this.score += pts;
    p.pts = (p.pts || 0) + pts;
    this.ev = { by: p.id, ok, bad, pts, w, hand, t: Date.now() };
    if (this.won()) this.final = this.players.map((x) => ({ id: x.id, name: x.name, kind: x.kind, pts: x.pts || 0 })).sort((a, b) => b.pts - a.pts);
    p.pend = {}; p.misses = 0;
    this.turn++;
    this.armTimer();
    this.touch();
    return true;
  }

  /** Troca de lugar duas letras do saco (bag + devolvidas), sem alterar o conteúdo. */
  swapEff(a, b) {
    if (a === b) return;
    const at = (i) => (i < this.bag.length ? [this.bag, i] : [this.ret, i - this.bag.length]);
    const [A, ia] = at(a), [B, ib] = at(b);
    [A[ia], B[ib]] = [B[ib], A[ia]];
  }

  mulligan(p, idxs) {
    if (this.won()) return { ok: false, reason: 'A cruzada já foi completada.' };
    if (this.active() !== p) return { ok: false, reason: 'Não é a sua vez.' };
    if (this.mt === this.turn) return { ok: false, reason: 'Você já trocou letras neste turno.' };
    if (!Array.isArray(idxs)) return { ok: false, reason: 'Seleção inválida.' };
    const sel = [...new Set(idxs)].filter((i) => Number.isInteger(i) && i >= 0 && i < p.rack.length && p.rack[i] && !Object.values(p.pend).includes(i));
    if (!sel.length) return { ok: false, reason: 'Escolha letras que ainda não foram colocadas no tabuleiro.' };
    const back = [];
    for (const i of sel) {
      // prefere uma letra DIFERENTE da que está sendo devolvida (senão a troca parece não ter funcionado)
      const eff = this.eff();
      let j = -1;
      for (let x = this.drawn; x < eff.length; x++) if (eff[x] !== p.rack[i]) { j = x; break; }
      if (j < 0) { if (this.drawn >= eff.length) break; j = this.drawn; } // só restam letras iguais
      this.swapEff(this.drawn, j);
      const n = this.eff()[this.drawn++];
      back.push(p.rack[i]); p.rack[i] = n;
    }
    if (!back.length) return { ok: false, reason: 'O saco está vazio: não há letras novas para trocar.' };
    this.ret.push(...back);
    this.mt = this.turn; p.misses = 0; this.touch();
    return { ok: true, n: back.length, wanted: sel.length };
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
      id: x.id, name: x.name, kind: x.kind || KINDS[i % 4], pts: x.pts || 0, idle: (x.misses || 0) >= 2, connected: (this.sockets.get(x.id)?.size || 0) > 0,
      rackCount: x.rack.filter(Boolean).length,
      pend: act === x ? Object.fromEntries(Object.entries(x.pend).map(([k, i2]) => [k, x.rack[i2]])) : {},
    }));
    return {
      t: 'state', code: this.code, deadline: this.won() ? null : this.deadline || null, turnMs: this.turnMs || TURN_MS, now: Date.now(), round: this.round || 1, max: this.max, mode: this.mode, you: p?.id || null, turn: act?.id || null, order, board: this.board, score: this.score, streak: this.streak,
      bagLeft: this.bagLeft(), mulUsed: this.mt === this.turn, won: this.won(), ev: this.ev, final: this.won() ? this.final || null : null,
      rack: p ? p.rack : [], mypend: p ? p.pend : {},
    };
  }
}

export class Rooms {
  constructor(db) {
    this.db = db; this.map = new Map(); this.timers = new Map(); this.load();
    // confere os prazos dos turnos a cada meio segundo
    this.tick = setInterval(() => {
      const now = Date.now();
      for (const room of this.map.values()) {
        if (room.deadline && now >= room.deadline) { if (room.timeout()) this.broadcast(room); else room.deadline = null; }
      }
    }, 500);
    this.tick.unref?.();
  }

  load() {
    const rows = this.db.prepare('SELECT json FROM rooms').all();
    for (const r of rows) { try { const room = new Room(JSON.parse(r.json)); room.armTimer(); this.map.set(room.code, room); } catch { /* ignora */ } }
  }
  get(code) { return this.map.get(String(code).toUpperCase()) || null; }

  create(mode = 'duo') {
    const bank = approvedBank(this.db);
    const g = GEN[mode] || GEN.duo;
    mode = GEN[mode] ? mode : 'duo';
    const puz = generate(bank, { R: g.R, C: g.C, minLetters: g.minLetters, tries: g.tries });
    if (!puz) return { error: `O banco tem poucas palavras (${bank.size}). Cadastre mais pela API.` };
    let code;
    do { code = Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join(''); } while (this.map.has(code));
    const room = Room.create(code, puz, mode);
    this.map.set(code, room);
    this.save(room);
    return { room };
  }

  /** Gera outro tabuleiro para a sala, evitando repetir as palavras do anterior quando o banco permite. */
  newRound(room) {
    const g = GEN[room.mode] || GEN.duo;
    const bank = approvedBank(this.db);
    const prev = new Set(room.puz.words.map((w) => w.a));
    const fresh = new Map([...bank].filter(([a]) => !prev.has(a)));
    const puz = generate(fresh.size >= 40 ? fresh : bank, { R: g.R, C: g.C, minLetters: g.minLetters, tries: g.tries });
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
