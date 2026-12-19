import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from './generator.js';
import { approvedBank } from './words.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let THEMES = {};
try { THEMES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'themes.json'), 'utf-8')); } catch { /* sem temas: o chefão usa o banco inteiro */ }

const HAND = 7;
export const COOP_MIN_HAND = 3; // com 3 letras na mão ninguém pode mais ressuscitar (cada ressurreição custa 1 espaço)
const TRADE_COOLDOWN_MS = Math.round((Number(process.env.TRADE_COOLDOWN_SECONDS ?? 5)) * 1000);
// Campanha cooperativa: dificuldade gradual até o chefão temático.
export const PHASES = [
  { name: 'Aquecimento', emoji: '🌱', R: 8, C: 7, minLetters: 24, tries: 150, maxLen: 5, bias: -1, turn: 120 },
  { name: 'Trilha', emoji: '🌿', R: 9, C: 8, minLetters: 32, tries: 150, maxLen: 6, bias: -0.3, turn: 105 },
  { name: 'Montanha', emoji: '⛰️', R: 10, C: 8, minLetters: 38, tries: 120, bias: 0.3, turn: 90 },
  { name: 'Tempestade', emoji: '⛈️', R: 12, C: 9, minLetters: 50, tries: 100, bias: 1, turn: 75 },
  { name: 'Chefão', emoji: '👑', R: 12, C: 9, minLetters: 46, tries: 100, bias: 1, turn: 60, boss: true, effects: ['eco', 'relogio'] },
];
export const THEME_KEYS = () => Object.keys(THEMES);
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
  coop: { R: 8, C: 7, minLetters: 24, tries: 150, max: 4, decoys: 6 },
};

const pid = (token) => crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 10);
const cellsOf = (w) => Array.from({ length: w.a.length }, (_, i) => `${w.r + (w.d === 'D' ? i : 0)},${w.c + (w.d === 'A' ? i : 0)}`);

const coopDecoys = (sol) => Math.max(5, Math.round(Object.keys(sol).length * 0.15));

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

export class Room {
  constructor(data) { Object.assign(this, data); this.mode = this.mode || 'duo'; this.max = this.max || GEN[this.mode].max;
    this.phase = this.phase || 0; this.status = this.status || 'playing'; this.deaths = this.deaths || 0; this.revives = this.revives || 0; this.sockets = new Map(); this.spectators = new Set(); }

  static build(puz, decoys = 8) {
    // decoys pode ser função da solução (campanha: ~15% de letras extras)
    const sol = {};
    puz.words.forEach((w) => cellsOf(w).forEach((k, i) => { sol[k] = w.a[i]; }));
    const bag = Object.values(sol);
    const nd = typeof decoys === 'function' ? decoys(sol) : decoys;
    for (let i = 0; i < nd; i++) bag.push(EXTRA[crypto.randomInt(EXTRA.length)]);
    shuffle(bag);
    return { sol, bag };
  }

  static create(code, puz, mode = 'duo') {
    const { sol, bag } = Room.build(puz, mode === 'coop' ? coopDecoys : GEN[mode].decoys);
    return new Room({ code, puz, sol, bag, mode, max: GEN[mode].max, drawn: 0, ret: [], board: {}, players: [], turn: 0, mt: -1, score: 0, streak: 0, round: 1, ev: null, created: Date.now(), updated: Date.now() });
  }

  /** Novo tabuleiro na mesma sala: mantém jogadores, pontos e sequência. */
  newRound(puz) {
    const { sol, bag } = Room.build(puz, this.mode === 'coop' ? coopDecoys : GEN[this.mode].decoys);
    // Cada rodada começa do zero: estrelas e sequência de todos voltam a 0.
    Object.assign(this, { puz, sol, bag, drawn: 0, ret: [], board: {}, mt: -1, ev: null, final: null, score: 0, streak: 0, round: (this.round || 1) + 1, rev: (this.rev || 0) + 1 });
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
    this.nextAlive();
    if (this.isCoop() && this.players.length && !this.anyAlive() && !this.won()) this.status = 'defeat';
    this.armTimer();
    this.touch();
    return true;
  }

  toJSON() {
    const { code, puz, sol, bag, drawn, ret, board, players, turn, mt, score, streak, round, ev, created, updated, mode, max, final, phase, theme, status, deaths, revives, rev } = this;
    return { code, puz, sol, bag, drawn, ret, board, players, turn, mt, score, streak, round, ev, created, updated, mode, max, final, phase, theme, status, deaths, revives, rev };
  }

  touch() { this.updated = Date.now(); }

  isCoop() { return this.mode === 'coop'; }
  phaseInfo() { return this.isCoop() ? PHASES[Math.min(this.phase, PHASES.length - 1)] : null; }
  /** Partida encerrada (cruzada completa ou derrota no coop): ninguém joga mais. */
  finished() { return this.won() || this.status === 'defeat'; }
  isAlive(p) { return p.alive !== false; }
  anyAlive() { return this.players.some((x) => this.isAlive(x)); }
  /** Pula quem está fora de combate. Retorna false se não sobrou ninguém vivo. */
  nextAlive() {
    const n = this.players.length;
    for (let i = 0; i < n; i++) { if (this.isAlive(this.players[this.turn % n])) return true; this.turn++; }
    return !n;
  }

  /** Define o prazo do turno atual. Sem timer com 1 jogador só ou com a partida terminada. */
  armTimer() {
    const act = this.active();
    if (!act || this.players.length < 2 || this.finished()) { this.deadline = null; return; }
    const base = this.isCoop() && !process.env.TURN_SECONDS ? this.phaseInfo().turn * 1000 : TURN_MS;
    this.turnMs = (act.misses || 0) >= 2 ? AFK_MS : base;
    this.deadline = Date.now() + this.turnMs;
  }

  /** Tempo esgotado: a vez passa, as letras ainda não confirmadas voltam para a mão. */
  timeout() {
    const p = this.active();
    if (!p || this.finished() || this.players.length < 2) return false;
    p.pend = {}; p.misses = (p.misses || 0) + 1; this.streak = 0;
    this.ev = { by: p.id, ok: 0, bad: 0, pts: 0, w: [], hand: 0, timeout: true, t: Date.now() };
    this.turn++; this.nextAlive(); this.armTimer(); this.touch();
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
    const p = { id: pid(token), token: String(token), name, kind: KINDS.find((k) => !used.has(k)) || 'cat', pts: 0, alive: true, cap: HAND, rack: this.draw(HAND), pend: {}, joined: Date.now() };
    this.players.push(p);
    if (!this.deadline) this.armTimer();
    this.touch();
    return p;
  }

  setPend(p, pend) {
    if (this.active() !== p || this.finished()) return false;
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
    if (this.active() !== p || this.finished()) return false;
    let ok = 0, bad = 0;
    const held = p.rack.filter(Boolean).length;
    const before = this.puz.words.map((w) => cellsOf(w).every((k) => this.board[k] === this.sol[k]));
    const prevKeys = Object.keys(this.board);
    for (const [k, idx] of Object.entries(p.pend)) {
      if (p.rack[idx] === this.sol[k]) { this.board[k] = p.rack[idx]; p.rack[idx] = this.draw(1)[0] || ''; ok++; } else bad++;
    }
    // Coop: errou uma letra = perde a única vida. No chefão ("eco"), cada erro também apaga uma letra já confirmada.
    let eco = null;
    if (this.isCoop() && bad > 0) {
      p.alive = false; this.deaths++;
      if (this.phaseInfo().effects?.includes('eco') && prevKeys.length) {
        eco = prevKeys[crypto.randomInt(prevKeys.length)];
        this.ret.push(this.board[eco]); delete this.board[eco];
      }
    }
    const w = [];
    this.puz.words.forEach((x, i) => { if (!before[i] && cellsOf(x).every((k) => this.board[k] === this.sol[k])) w.push(i); });
    const perfect = bad === 0 && ok > 0;
    const hand = perfect && ok === held && ok >= 3 ? HAND_BONUS : 0; // "mão limpa"
    const pts = ok * 10 + w.length * 50 + hand + (perfect ? this.streak * 5 : 0);
    this.streak = perfect ? this.streak + 1 : 0;
    this.score += pts;
    p.pts = (p.pts || 0) + pts;
    this.ev = { by: p.id, ok, bad, pts, w, hand, dead: this.isCoop() && bad > 0, eco, t: Date.now() };
    if (this.won() && this.isCoop()) {
      this.status = this.phase >= PHASES.length - 1 ? 'victory' : 'clear';
      const bonus = 100 * (this.phase + 1) + (this.phaseInfo().boss ? 400 : 0);
      this.score += bonus; this.ev.pts += bonus; this.ev.bonus = bonus;
    } else if (this.won()) this.final = this.players.map((x) => ({ id: x.id, name: x.name, kind: x.kind, pts: x.pts || 0 })).sort((a, b) => b.pts - a.pts);
    p.pend = {}; p.misses = 0;
    this.turn++;
    this.nextAlive();
    if (this.isCoop() && !this.won() && !this.anyAlive()) this.status = 'defeat';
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
    if (this.finished()) return { ok: false, reason: 'A fase já terminou.' };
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

  /** Coop: ressuscita um colega gastando um espaço da própria mão (a letra sacrificada volta ao saco). */
  revive(p, targetId, idx) {
    if (!this.isCoop()) return { ok: false, reason: 'Ressuscitar só existe no modo Coop.' };
    if (this.finished()) return { ok: false, reason: 'A fase já terminou.' };
    if (!this.isAlive(p)) return { ok: false, reason: 'Você está fora de combate: peça para alguém ressuscitar você.' };
    const t = this.players.find((x) => x.id === targetId);
    if (!t || t === p) return { ok: false, reason: 'Escolha um colega para ressuscitar.' };
    if (this.isAlive(t)) return { ok: false, reason: `${t.name} já está vivo.` };
    if ((p.cap || HAND) <= COOP_MIN_HAND) return { ok: false, reason: `Sua mão já está no mínimo (${COOP_MIN_HAND} espaços): não dá mais para ressuscitar.` };
    if (!Number.isInteger(idx) || idx < 0 || idx >= p.rack.length) return { ok: false, reason: 'Escolha o espaço da sua mão que será sacrificado.' };
    if (Object.values(p.pend).includes(idx)) return { ok: false, reason: 'Essa letra está no tabuleiro neste turno. Escolha outra.' };
    if (p.rack[idx]) this.ret.push(p.rack[idx]);
    p.rack.splice(idx, 1); p.cap = (p.cap || HAND) - 1;
    for (const k of Object.keys(p.pend)) if (p.pend[k] > idx) p.pend[k]--;
    t.alive = true; t.misses = 0; this.revives++;
    this.ev = { kind: 'revive', by: p.id, target: t.id, t: Date.now() };
    this.armTimer(); this.touch();
    return { ok: true, target: t, cap: p.cap };
  }

  /** Coop: troca letras com um colega a qualquer momento (sem esperar a vez). Você escolhe a sua e a dele. */
  trade(p, targetId, give, take) {
    if (!this.isCoop()) return { ok: false, reason: 'Trocar com colegas só existe no modo Coop.' };
    if (this.finished()) return { ok: false, reason: 'A fase já terminou.' };
    const t = this.players.find((x) => x.id === targetId);
    if (!t || t === p) return { ok: false, reason: 'Escolha um colega para trocar.' };
    if (!this.isAlive(p)) return { ok: false, reason: 'Você está fora de combate.' };
    if (!this.isAlive(t)) return { ok: false, reason: `${t.name} está fora de combate: ressuscite antes de trocar.` };
    const wait = (p.lastTrade || 0) + TRADE_COOLDOWN_MS - Date.now();
    if (wait > 0) return { ok: false, reason: `Aguarde ${Math.ceil(wait / 1000)} s para trocar de novo.` };
    if (!Number.isInteger(give) || give < 0 || give >= p.rack.length || !p.rack[give]) return { ok: false, reason: 'Escolha uma letra sua para dar.' };
    if (!Number.isInteger(take) || take < 0 || take >= t.rack.length || !t.rack[take]) return { ok: false, reason: 'Escolha uma letra do colega para pegar.' };
    if (Object.values(p.pend).includes(give)) return { ok: false, reason: 'Essa letra sua está no tabuleiro neste turno.' };
    if (Object.values(t.pend).includes(take)) return { ok: false, reason: 'Essa letra do colega está no tabuleiro neste turno.' };
    const gave = p.rack[give], got = t.rack[take];
    p.rack[give] = got; t.rack[take] = gave; p.lastTrade = Date.now(); this.touch();
    return { ok: true, gave, got, with: t };
  }

  /** Coop: monta o tabuleiro de uma fase (próxima, de novo ou campanha nova) e revive todos. */
  setPhase(puz, phase, { full = false, theme } = {}) {
    const { sol, bag } = Room.build(puz, coopDecoys);
    Object.assign(this, { puz, sol, bag, drawn: 0, ret: [], board: {}, mt: -1, ev: null, final: null, status: 'playing', phase, rev: (this.rev || 0) + 1 });
    if (theme) this.theme = theme;
    if (full) Object.assign(this, { score: 0, streak: 0, deaths: 0, revives: 0, round: (this.round || 1) + 1 });
    for (const p of this.players) {
      p.alive = true; p.pend = {}; p.misses = 0;
      if (full) { p.cap = HAND; p.pts = 0; }
      p.rack = this.draw(p.cap || HAND);
    }
    this.nextAlive(); this.armTimer(); this.touch();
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
      ...(this.isCoop() ? { alive: this.isAlive(x), cap: x.cap || HAND, hand: x.rack.slice(), handPend: Object.values(x.pend) } : {}),
    }));
    const ph = this.phaseInfo(), th = THEMES[this.theme];
    const coop = this.isCoop() ? {
      phase: this.phase, total: PHASES.length, name: ph.name, emoji: ph.emoji, boss: !!ph.boss, effects: ph.effects || [], turn: ph.turn,
      theme: ph.boss && th ? { name: th.name, emoji: th.emoji, boss: th.boss } : null,
      next: PHASES[this.phase + 1] ? { name: PHASES[this.phase + 1].name, emoji: PHASES[this.phase + 1].emoji, boss: !!PHASES[this.phase + 1].boss, theme: PHASES[this.phase + 1].boss && th ? th.boss : null } : null,
      status: this.status, deaths: this.deaths, revives: this.revives, minHand: COOP_MIN_HAND,
      tradeWait: p ? Math.max(0, (p.lastTrade || 0) + TRADE_COOLDOWN_MS - Date.now()) : 0,
    } : null;
    return {
      t: 'state', code: this.code, deadline: this.finished() ? null : this.deadline || null, turnMs: this.turnMs || TURN_MS, now: Date.now(), round: this.round || 1, max: this.max, mode: this.mode, you: p?.id || null, turn: act?.id || null, order, board: this.board, score: this.score, streak: this.streak,
      bagLeft: this.bagLeft(), mulUsed: this.mt === this.turn, won: this.won(), status: this.status, coop, ev: this.ev, final: this.won() && !this.isCoop() ? this.final || null : null,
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

  /** Gera o tabuleiro de uma fase da campanha (filtra por tamanho e tema; relaxa se o banco for pequeno). */
  genPhase(idx, themeKey, prevWords) {
    const ph = PHASES[idx], bank = approvedBank(this.db);
    const themeSet = ph.boss && THEMES[themeKey] ? new Set(THEMES[themeKey].words) : null;
    const base = (a) => (!ph.maxLen || a.length <= ph.maxLen) && (!themeSet || themeSet.has(a));
    const tries = [
      { min: ph.minLetters, f: (a) => base(a) && !(prevWords && prevWords.has(a)) },
      { min: Math.round(ph.minLetters * 0.9), f: base },
      { min: Math.round(ph.minLetters * 0.8), f: (a) => !ph.maxLen || a.length <= ph.maxLen },
      { min: Math.round(ph.minLetters * 0.7), f: () => true },
    ];
    for (const t of tries) {
      const puz = generate(bank, { R: ph.R, C: ph.C, minLetters: t.min, tries: ph.tries, bias: ph.bias, filter: t.f });
      if (puz) return puz;
    }
    return null;
  }

  create(mode = 'duo') {
    const bank = approvedBank(this.db);
    mode = GEN[mode] ? mode : 'duo';
    const g = GEN[mode];
    const theme = mode === 'coop' ? THEME_KEYS()[crypto.randomInt(Math.max(1, THEME_KEYS().length))] : undefined;
    const puz = mode === 'coop' ? this.genPhase(0, theme) : generate(bank, { R: g.R, C: g.C, minLetters: g.minLetters, tries: g.tries });
    if (!puz) return { error: `O banco tem poucas palavras (${bank.size}). Cadastre mais pela API.` };
    let code;
    do { code = Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join(''); } while (this.map.has(code));
    const room = Room.create(code, puz, mode);
    if (theme) room.theme = theme;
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

  /** Coop: 'next' (fase concluída), 'retry' (derrota: mesma fase) ou 'restart' (campanha nova). */
  coopAdvance(room, how) {
    const prev = new Set(room.puz.words.map((w) => w.a));
    if (how === 'next' && room.status === 'clear') {
      const puz = this.genPhase(room.phase + 1, room.theme, prev);
      if (!puz) return { error: 'Não consegui montar a próxima fase.' };
      room.setPhase(puz, room.phase + 1);
    } else if (how === 'retry' && room.status === 'defeat') {
      const puz = this.genPhase(room.phase, room.theme, prev);
      if (!puz) return { error: 'Não consegui montar a fase.' };
      room.setPhase(puz, room.phase);
    } else if (how === 'restart' && (room.status === 'defeat' || room.status === 'victory')) {
      const keys = THEME_KEYS(), theme = keys.length ? keys[crypto.randomInt(keys.length)] : undefined;
      const puz = this.genPhase(0, theme, prev);
      if (!puz) return { error: 'Não consegui montar a campanha.' };
      room.setPhase(puz, 0, { full: true, theme });
    } else return { error: 'Essa opção não está disponível agora.' };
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
