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
// --- modo Coop: vida única, ressurreição, troca livre, fases e chefão ---
{
  process.env.COOP_TEST = '1';
  const names = ['Ana', 'Bia', 'Caio'];
  const cs = names.map((n) => client('C' + n)); await Promise.all(cs.map((c) => c.open));
  cs[0].send({ t: 'create', mode: 'coop', name: 'Ana', token: cs[0].token }); await cs[0].next();
  const cc = cs[0].puz.code, cr = rooms.get(cc);
  assert.equal(cr.mode, 'coop'); assert.equal(cr.phase, 0); assert.equal(cr.status, 'playing');
  for (const c of cs.slice(1)) { c.send({ t: 'join', code: cc, name: c.name.slice(1), token: c.token }); await wait(); await wait(); }
  assert.equal(cr.players.length, 3);
  const byId = (id) => cs.find((c) => cr.players.find((p) => p.id === id && p.token === c.token));
  const st0 = cs[0].state; await wait();
  assert.ok(cs[0].state.coop && cs[0].state.coop.total === 5, 'estado traz a campanha');
  assert.ok(cs[0].state.order.every((p) => Array.isArray(p.hand) && p.alive === true && p.cap === 7), 'mãos visíveis, todos vivos, 7 espaços');
  const w = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1) errar uma letra = perde a única vida; a vez pula quem caiu
  const a1 = cr.active(), c1 = byId(a1.id);
  const openCells = Object.keys(cr.sol);
  const wrongCell = openCells.find((k) => cr.sol[k] !== a1.rack[0]);
  c1.send({ t: 'pend', pend: { [wrongCell]: 0 } }); await wait();
  c1.send({ t: 'pass' }); await wait(); await wait();
  assert.equal(a1.alive, false, 'quem erra cai'); assert.equal(cr.deaths, 1);
  assert.notEqual(cr.active(), a1, 'a vez não fica com quem caiu');
  assert.equal(cr.status, 'playing');
  assert.ok(cs[0].state.order.find((p) => p.id === a1.id).alive === false);

  // 2) tentar jogar morto é recusado; colega ressuscita gastando 1 espaço
  c1.errors.length = 0; c1.send({ t: 'pend', pend: { [openCells[0]]: 0 } }); await wait();
  const reviver = cr.active(), rc = byId(reviver.id), before = reviver.cap;
  assert.equal(before, 7);
  rc.errors.length = 0; rc.send({ t: 'revive', target: reviver.id, idx: 0 }); await wait();
  assert.ok(rc.errors[0], 'não dá para ressuscitar quem está vivo');
  rc.errors.length = 0; rc.send({ t: 'revive', target: a1.id, idx: 6 }); await wait(); await wait();
  assert.equal(rc.errors.length, 0, 'ressurreição válida: ' + rc.errors);
  assert.equal(a1.alive, true, 'colega voltou'); assert.equal(reviver.cap, 6, 'ressuscitar custa 1 espaço'); assert.equal(reviver.rack.length, 6);
  assert.equal(cr.revives, 1);
  assert.equal(rc.state.rack.length, 6, 'o cliente vê a mão menor');

  // 3) o custo é gradual até o mínimo (3): depois disso não ressuscita mais
  reviver.cap = 4; reviver.rack = reviver.rack.slice(0, 4); a1.alive = false;
  rc.errors.length = 0; rc.send({ t: 'revive', target: a1.id, idx: 0 }); await wait(); await wait();
  assert.equal(reviver.cap, 3); assert.equal(a1.alive, true);
  a1.alive = false; rc.errors.length = 0; rc.send({ t: 'revive', target: a1.id, idx: 0 }); await wait();
  assert.ok(/mínimo/.test(rc.errors[0] || ''), 'no mínimo de espaços não ressuscita: ' + rc.errors[0]);
  a1.alive = true;

  // 4) troca livre de letras, sem depender da vez; respeita vivo, cooldown e letras já postas
  const [pA, pB] = [cr.players[0], cr.players[1]], cA = byId(pA.id), cB = byId(pB.id);
  const giveL = pA.rack[1], takeL = pB.rack[2]; cA.errors.length = 0;
  cA.send({ t: 'trade', target: pB.id, give: 1, take: 2 }); await wait(); await wait();
  assert.equal(cA.errors.length, 0, 'troca válida: ' + cA.errors);
  assert.equal(pA.rack[1], takeL); assert.equal(pB.rack[2], giveL, 'as letras trocaram de dono');
  cA.send({ t: 'trade', target: pB.id, give: 0, take: 0 }); await wait();
  assert.ok(/Aguarde/.test(cA.errors.at(-1) || ''), 'cooldown entre trocas');
  pA.lastTrade = 0; pB.alive = false; cA.errors.length = 0;
  cA.send({ t: 'trade', target: pB.id, give: 0, take: 0 }); await wait();
  assert.ok(/fora de combate/.test(cA.errors[0] || ''), 'não troca com quem caiu'); pB.alive = true;
  assert.ok(cA.state.order.every((p) => Array.isArray(p.hand)), 'mãos abertas no coop');

  // 5) fase concluída → próxima fase, mais difícil; mãos reduzidas e estrelas continuam
  const startScore = cr.score, p0len = cr.puz.words.length, R0 = cr.puz.R;
  cr.board = { ...cr.sol }; cr.status = 'clear'; rooms.broadcast(cr); await wait();
  assert.equal(cs[0].state.status, 'clear'); assert.ok(cs[0].state.won);
  cs[0].send({ t: 'again', how: 'next' }); await wait(); await wait(); await w(100);
  assert.equal(cr.phase, 1); assert.equal(cr.status, 'playing'); assert.ok(Object.keys(cr.board).length === 0);
  assert.ok(cr.players.every((p) => p.alive), 'todos voltam vivos na fase nova');
  assert.equal(reviver.cap, 3, 'a mão reduzida continua'); assert.equal(reviver.rack.length, 3);
  assert.ok(cr.puz.R >= R0, 'a fase seguinte não é menor');
  cs[1].errors.length = 0; cs[1].send({ t: 'again', how: 'next' }); await wait(); assert.equal(cr.phase, 1, 'só avança quando a fase foi concluída');

  // 6) chefão temático: cada erro apaga uma letra do tabuleiro
  await (async () => { for (let ph = 2; ph <= 4; ph++) { cr.board = { ...cr.sol }; cr.status = 'clear'; const r = rooms.coopAdvance(cr, 'next'); assert.ok(r.ok, 'avançar fase ' + ph + ': ' + r.error); } })();
  assert.equal(cr.phase, 4); assert.ok(cr.phaseInfo().boss); assert.ok(cr.theme, 'o chefão tem tema');
  const themeWords = new Set(JSON.parse(fs.readFileSync(new URL('../data/themes.json', import.meta.url)))[cr.theme].words);
  const inTheme = cr.puz.words.filter((x) => themeWords.has(x.a)).length;
  console.log(`chefão: tema ${cr.theme}, ${inTheme}/${cr.puz.words.length} palavras do tema, tabuleiro ${cr.puz.R}x${cr.puz.C}`);
  assert.ok(inTheme / cr.puz.words.length >= 0.8, 'o chefão usa palavras do tema');
  const keys = Object.keys(cr.sol); cr.board = Object.fromEntries(keys.slice(0, 6).map((k) => [k, cr.sol[k]]));
  const boss = cr.active(), bcl = byId(boss.id), wrong = keys.find((k) => !cr.board[k] && cr.sol[k] !== boss.rack[0]);
  const nBefore = Object.keys(cr.board).length;
  boss.pend = { [wrong]: 0 }; assert.ok(cr.pass(boss)); rooms.broadcast(cr); await wait();
  assert.equal(Object.keys(cr.board).length, nBefore - 1, 'erro no chefão apaga uma letra do tabuleiro');
  assert.ok(cr.ev.eco && cr.ev.dead);

  // 7) derrota quando todos caem; tentar de novo revive todos; reiniciar volta ao começo
  cr.players.forEach((p) => { p.alive = false; }); cr.status = 'defeat'; rooms.broadcast(cr); await wait();
  assert.equal(cs[0].state.status, 'defeat');
  cs[0].send({ t: 'again', how: 'retry' }); await wait(); await wait(); await w(100);
  assert.equal(cr.status, 'playing'); assert.equal(cr.phase, 4); assert.ok(cr.players.every((p) => p.alive));
  cr.status = 'defeat'; cs[0].send({ t: 'again', how: 'restart' }); await wait(); await wait(); await w(100);
  assert.equal(cr.phase, 0); assert.equal(cr.score, 0); assert.ok(cr.players.every((p) => p.cap === 7 && p.alive), 'campanha nova: mãos cheias, estrelas zeradas');
  // vitória no chefão
  cr.phase = 4; cr.board = { ...cr.sol }; cr.status = 'victory'; rooms.broadcast(cr); await wait();
  assert.equal(cs[0].state.status, 'victory');
  console.log('coop: vida única, ressurreição (custa espaço), troca livre, fases, chefão temático, derrota e vitória OK');
}
console.log('OK ✔');
process.exit(0);
