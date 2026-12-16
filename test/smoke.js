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
process.env.TURN_SECONDS = '2'; process.env.AFK_SECONDS = '1'; // turnos curtos só no teste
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
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.t === 'state') { c.state = m; c.waiters.splice(0).forEach((f) => f()); } if (m.t === 'joined') c.puz = m; if (m.t === 'error') c.errors.push(m.msg); if (m.t === 'swapped') c.swapped = (c.swapped || 0) + 1; });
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
assert.ok(Array.isArray(room.final) && room.final.length === 2, 'ranking final fica guardado');
assert.ok(room.final[0].pts >= room.final[1].pts, 'ranking ordenado por estrelas');
assert.ok(a.state.final && a.state.final.length === 2, 'o cliente recebe o ranking');
console.log('ranking final:', room.final.map((x) => x.name + '=' + x.pts).join(' > '));
const oldWords = new Set(room.puz.words.map((w) => w.a));
let joinedAgain = 0; a.ws.on('message', (d) => { if (JSON.parse(d).t === 'joined') joinedAgain++; });
a.send({ t: 'again' }); await wait(); await wait();
assert.equal(room.round, 2, 'deveria ir para a rodada 2');
assert.ok(!room.won() && Object.keys(room.board).length === 0, 'tabuleiro novo deve estar vazio');
assert.equal(joinedAgain, 1, 'o cliente recebe o novo tabuleiro');
const overlap = room.puz.words.filter((w) => oldWords.has(w.a)).length;
console.log(`rodada 2: ${room.puz.words.length} palavras, ${overlap} repetidas da rodada 1`);
assert.equal(room.score, 0, 'estrelas da equipe zeram na rodada nova');
assert.ok(room.players.every((p) => p.pts === 0), 'estrelas de cada jogador zeram na rodada nova');
assert.equal(room.streak, 0, 'sequência também zera');
assert.equal(a.state.final, null);
assert.ok(a.state.order.every((p) => p.pts === 0), 'o cliente vê todos com 0 estrelas');
b.send({ t: 'again' }); await wait(); assert.equal(room.round, 2, 'again com jogo em andamento é ignorado');
// --- sair da sala ---
b.send({ t: 'leave' }); await wait(); await wait();
assert.equal(room.players.length, 1, 'um jogador saiu');
assert.ok(rooms.get(code), 'sala continua com 1 jogador');
a.send({ t: 'leave' }); c3.send({ t: 'leave' }); await wait(); await wait();
assert.equal(rooms.get(code), null, 'sala vazia é removida');
// jogada inválida: letra que o jogador não tem

// --- troca de letras (mulligan): uma vez por turno, por jogador ---
{
  const x = client('Mulia'), y = client('Mulib'); await Promise.all([x.open, y.open]);
  x.send({ t: 'create', name: 'Mulia', token: x.token }); await x.next();
  const mc = x.puz.code, mr = rooms.get(mc);
  y.send({ t: 'join', code: mc, name: 'Mulib', token: y.token }); await y.next();
  const byName = { Mulia: x, Mulib: y };
  let okSwaps = 0;
  for (let turn = 0; turn < 8; turn++) {
    const act = mr.active(), me = byName[act.name], other = act.name === 'Mulia' ? y : x;
    const before = me.state.rack.join('');
    other.errors.length = 0; me.errors.length = 0;
    other.send({ t: 'mul', idxs: [0, 1] }); await wait(); assert.ok(other.errors[0]?.includes('sua vez'), 'quem não está na vez não troca');
    me.send({ t: 'mul', idxs: [0, 1, 2].slice(0, 1 + (turn % 3)) }); await wait(); await wait();
    assert.equal(me.errors.length, 0, 'troca válida não deve dar erro: ' + me.errors);
    assert.notEqual(me.state.rack.join(''), before, 'a mão deveria mudar (turno ' + turn + ')');
    assert.equal(me.state.mulUsed, true);
    me.send({ t: 'mul', idxs: [3] }); await wait(); assert.ok(me.errors.at(-1)?.includes('já trocou'), 'segunda troca no mesmo turno é recusada');
    okSwaps++;
    me.send({ t: 'pass' }); await wait(); await wait();
    assert.equal(me.state.mulUsed, false, 'no turno seguinte a troca volta a estar disponível');
  }
  // bônus "mão limpa": gastar toda a mão (3+ letras) num turno, tudo certo = +30
  {
    const act = mr.active(), cl = byName[act.name], open = Object.keys(mr.sol).filter((k) => !mr.board[k]);
    const picks = open.slice(0, 3); act.rack = [mr.sol[picks[0]], mr.sol[picks[1]], mr.sol[picks[2]], '', '', '', ''];
    act.pend = {}; picks.forEach((k, i) => { act.pend[k] = i; });
    const antes = act.pts; mr.pass(act);
    assert.equal(mr.ev.hand, 30, 'mão limpa dá +30'); assert.ok(act.pts - antes >= 30 + 3 * 10, 'estrelas do jogador subiram');
    // sem bônus quando sobra letra na mão
    const act2 = mr.active(), open2 = Object.keys(mr.sol).filter((k) => !mr.board[k]);
    act2.rack = [mr.sol[open2[0]], mr.sol[open2[1]], mr.sol[open2[2]], 'Z', '', '', ''];
    act2.pend = { [open2[0]]: 0, [open2[1]]: 1, [open2[2]]: 2 }; mr.pass(act2);
    assert.equal(mr.ev.hand, 0, 'sem bônus se sobrou letra'); console.log('bônus mão limpa: +30 só quando a mão toda é gasta');
  }
  // saco vazio: explica o motivo em vez de falhar em silêncio
  mr.drawn = mr.eff().length; const a2 = byName[mr.active().name]; a2.errors.length = 0;
  a2.send({ t: 'mul', idxs: [0] }); await wait(); assert.ok(a2.errors[0]?.includes('saco está vazio'), 'saco vazio deve explicar: ' + a2.errors[0]);
  // selecionar só letras já colocadas no tabuleiro: explica também
  console.log(`troca de letras: ${okSwaps}/8 turnos OK, uma por turno, para os dois jogadores`);
}
// --- limite de tempo por turno ---
{
  const l1 = client('Lenta'), l2 = client('Rapida'); await Promise.all([l1.open, l2.open]);
  l1.send({ t: 'create', name: 'Lenta', token: l1.token }); await l1.next();
  const tc = l1.puz.code, tr = rooms.get(tc);
  assert.equal(tr.deadline, null, 'sozinho na sala o relógio não corre');
  l2.send({ t: 'join', code: tc, name: 'Rapida', token: l2.token }); await l2.next();
  assert.ok(tr.deadline && tr.deadline - Date.now() <= 2100 && tr.deadline - Date.now() > 1500, 'turno começa com o tempo cheio');
  await wait(); await wait();
  assert.ok(l1.state.deadline && l1.state.now, 'cliente recebe prazo e hora do servidor');
  const first = tr.active(), firstCl = first.name === 'Lenta' ? l1 : l2, secondCl = firstCl === l1 ? l2 : l1;
  const cell = Object.keys(tr.sol)[0];
  firstCl.send({ t: 'pend', pend: { [cell]: 0 } }); await wait();
  assert.equal(Object.keys(first.pend).length, 1);
  await new Promise((r) => setTimeout(r, 3200));
  assert.notEqual(tr.active(), first, 'tempo esgotado passa a vez');
  assert.equal(tr.ev.timeout, true); assert.equal(tr.ev.by, first.id);
  assert.equal(Object.keys(first.pend).length, 0, 'letras não confirmadas voltam para a mão');
  assert.equal(first.misses, 1); assert.equal(tr.streak, 0);
  assert.equal(firstCl.state.ev.timeout, true, 'o cliente é avisado do tempo esgotado');
  // ausência: depois de 2 turnos estourados o turno do jogador fica curto
  first.misses = 2;
  for (let i = 0; i < 80 && tr.active() !== first; i++) await new Promise((r) => setTimeout(r, 50)); // espera a vez voltar
  assert.equal(tr.active(), first, 'volta a vez do primeiro');
  assert.ok(tr.deadline - Date.now() <= 1100, 'turno do ausente é curto');
  assert.equal(firstCl.state.order.find((p) => p.id === first.id).idle, true);
  firstCl.send({ t: 'pend', pend: { [cell]: 0 } }); await wait();
  assert.equal(first.misses, 0, 'agir tira o jogador do estado ausente');
  console.log('tempo por turno: estoura → passa a vez, letras voltam, ausente tem turno curto');
}
// --- modo Turma: 4 jogadores, tabuleiro maior ---
const names = ['Ana', 'Bia', 'Caio', 'Duda', 'Eva'];
const sq = names.map((n) => client(n)); await Promise.all(sq.map((c) => c.open));
sq[0].send({ t: 'create', mode: 'squad', name: 'Ana', token: sq[0].token }); await sq[0].next();
const scode = sq[0].puz.code, sroom = rooms.get(scode);
assert.equal(sroom.max, 4); assert.ok(sq[0].puz.puz.R >= 13 && sq[0].puz.puz.C >= 9, 'tabuleiro da turma é maior');
for (const c of sq.slice(1)) { c.send({ t: 'join', code: scode, name: c.name, token: c.token }); await wait(); await wait(); }
assert.equal(sroom.players.length, 4, 'até 4 jogadores'); assert.equal(sq[4].state.you, null, 'o 5º só assiste');
assert.equal(new Set(sroom.players.map((p) => p.kind)).size, 4, 'cada jogador tem um bichinho diferente');
let sturns = 0;
while (!sroom.won() && sturns < 600) {
  const act = sroom.active(), cl = sq.find((c) => c.name === act.name);
  const rack = cl.state.rack, open = Object.keys(sroom.sol).filter((k) => !sroom.board[k]), pend = {}, uc = new Set();
  rack.forEach((L, i) => { if (!L) return; const k = open.find((x) => sroom.sol[x] === L && !uc.has(x)); if (k) { pend[k] = i; uc.add(k); } });
  cl.send({ t: 'pend', pend }); await wait(); cl.send({ t: 'pass' }); await wait(); sturns++;
}
console.log(`turma: ${sroom.puz.R}x${sroom.puz.C}, ${sroom.puz.words.length} palavras, completa: ${sroom.won()} em ${sturns} turnos, pontos por jogador: ${sroom.players.map((p) => p.name + '=' + p.pts).join(' ')}`);
assert.ok(sroom.won(), 'turma travou');
sq[0].send({ t: 'again' }); await wait(); await wait(); assert.equal(sroom.round, 2); assert.equal(sroom.max, 4, 'modo mantido na nova rodada');
console.log('rodada 2 da turma:', sroom.puz.R + 'x' + sroom.puz.C);
console.log('OK ✔');
process.exit(0);
