// Teste de ponta a ponta: sobe o servidor, usa a API de palavras, cria uma sala,
// entra com 2 jogadores via WebSocket e joga até completar a cruzada.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-'));
process.env.DB_PATH = path.join(tmp, 't.db');
process.env.API_KEY = 'segredo-de-teste';
const { server, rooms } = await import('../server.js');
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const H = { 'content-type': 'application/json', 'x-api-key': process.env.API_KEY };
const seed = JSON.parse(fs.readFileSync(new URL('../data/seed-words.json', import.meta.url)));

// --- API ---
assert.equal((await fetch(`${base}/api/words`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })).status, 401);
let r = await (await fetch(`${base}/api/words`, { method: 'POST', headers: H, body: JSON.stringify([
  { answer: 'água', clue: 'Líquido que a gente bebe todo dia' },   // acento → AGUA
  { answer: 'CAO', clue: 'Melhor amigo do homem' },
  { answer: 'ab', clue: 'curta demais' },                          // rejeita: 2 letras
  { answer: 'GATO', clue: 'O gato mia' },                          // rejeita: dica contém a resposta
] ) })).json();
console.log('API insert →', r.inserted, 'inseridas,', r.rejected.length, 'rejeitadas');
assert.equal(r.inserted, 2); assert.equal(r.rejected.length, 2);
r = await (await fetch(`${base}/api/words`, { method: 'POST', headers: H, body: JSON.stringify(seed) })).json();
console.log('seed →', r.inserted, 'inseridas');
const st = await (await fetch(`${base}/api/stats`)).json();
console.log('stats →', JSON.stringify(st));

// --- WebSocket ---
const url = base.replace('http', 'ws') + '/ws';
function client(name) {
  const ws = new WebSocket(url); const c = { ws, name, token: name.padEnd(20, 'x'), state: null, puz: null, errors: [], waiters: [] };
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.t === 'state') { c.state = m; c.waiters.splice(0).forEach((f) => f()); } if (m.t === 'joined') c.puz = m; if (m.t === 'error') c.errors.push(m.msg); });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.next = () => new Promise((res) => c.waiters.push(res));
  c.open = new Promise((res) => ws.on('open', res));
  return c;
}
const a = client('Silver'), b = client('Amigo');
await Promise.all([a.open, b.open]);
a.send({ t: 'create', name: 'Silver', token: a.token }); await a.next();
const code = a.puz.code; console.log('sala criada:', code, '— letras:', a.puz.puz.letters.length, 'dicas:', a.puz.puz.clues.length);
assert.ok(!JSON.stringify(a.puz).includes('"a":'), 'a solução não pode ir para o cliente');
b.send({ t: 'join', code, name: 'Amigo', token: b.token }); await b.next();
const room = rooms.get(code);
const c3 = client('Intruso'); await c3.open; c3.send({ t: 'join', code, name: 'Intruso', token: c3.token }); await c3.next();
assert.equal(c3.state.you, null, 'terceiro jogador vira espectador');
assert.equal(a.state.rack.length, 7); assert.equal(b.state.rack.length, 7);

let turns = 0, swaps = 0;
const wait = () => new Promise((r) => setTimeout(r, 15));
while (!room.won() && turns < 400) {
  const act = room.active(), cl = act.name === 'Silver' ? a : b;
  const rack = cl.state.rack, open = Object.keys(room.sol).filter((k) => !room.board[k]);
  const pend = {}, usedIdx = new Set(), usedCell = new Set();
  rack.forEach((L, i) => { if (!L) return; const k = open.find((x) => room.sol[x] === L && !usedCell.has(x)); if (k) { pend[k] = i; usedIdx.add(i); usedCell.add(k); } });
  // joga também uma letra errada de propósito de vez em quando (deve voltar para a mão)
  if (turns % 5 === 0) { const i = rack.findIndex((L, ix) => L && !usedIdx.has(ix)); const k = open.find((x) => !usedCell.has(x) && room.sol[x] !== rack[i]); if (i >= 0 && k) pend[k] = i; }
  if (!Object.keys(pend).length && !room.mt !== room.turn) { const idxs = rack.map((_, i) => i).filter((i) => rack[i]).slice(0, 3); cl.send({ t: 'mul', idxs }); swaps++; await wait(); }
  const before = room.score;
  cl.send({ t: 'pend', pend }); await wait();
  cl.send({ t: 'pass' }); await wait(); await wait();
  turns++;
}
console.log(`cruzada completa: ${room.won()} em ${turns} turnos, pontos: ${room.score}, trocas de letras: ${swaps}`);
assert.ok(room.won(), 'o jogo travou antes de terminar');
assert.ok(a.errors.length === 0 && b.errors.length === 0, 'erros: ' + a.errors + b.errors);
// --- novo tabuleiro na mesma sala ---
const oldWords = new Set(room.puz.words.map((w) => w.a));
let joinedAgain = 0; a.ws.on('message', (d) => { if (JSON.parse(d).t === 'joined') joinedAgain++; });
a.send({ t: 'again' }); await wait(); await wait();
assert.equal(room.round, 2, 'deveria ir para a rodada 2');
assert.ok(!room.won() && Object.keys(room.board).length === 0, 'tabuleiro novo deve estar vazio');
assert.equal(joinedAgain, 1, 'o cliente recebe o novo tabuleiro');
const overlap = room.puz.words.filter((w) => oldWords.has(w.a)).length;
console.log(`rodada 2: ${room.puz.words.length} palavras, ${overlap} repetidas da rodada 1, pontos mantidos: ${room.score}`);
assert.ok(room.score > 0);
b.send({ t: 'again' }); await wait(); assert.equal(room.round, 2, 'again com jogo em andamento é ignorado');
// --- sair da sala ---
b.send({ t: 'leave' }); await wait(); await wait();
assert.equal(room.players.length, 1, 'um jogador saiu');
assert.ok(rooms.get(code), 'sala continua com 1 jogador');
a.send({ t: 'leave' }); c3.send({ t: 'leave' }); await wait(); await wait();
assert.equal(rooms.get(code), null, 'sala vazia é removida');
// jogada inválida: letra que o jogador não tem

console.log('OK ✔');
process.exit(0);
