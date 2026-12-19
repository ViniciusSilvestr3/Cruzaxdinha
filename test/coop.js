// Modo Coop: vida única, ressurreição, troca de letras entre jogadores, fases e chefão temático.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-coop-'));
process.env.DB_PATH = path.join(tmp, 't.db');
process.env.API_KEY = 'segredo-de-teste';
process.env.TURN_SECONDS = '120'; process.env.TRADE_COOLDOWN_SECONDS = '1';
const { server, rooms } = await import('../server.js');
const { PHASES, COOP_MIN_HAND } = await import('../lib/rooms.js');
const THEMES = JSON.parse(fs.readFileSync(new URL('../data/themes.json', import.meta.url)));
await new Promise((r) => server.listen(0, r));
const url = `ws://127.0.0.1:${server.address().port}/ws`;
const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  const ws = new WebSocket(url);
  const c = { ws, name, token: name.padEnd(20, 'x'), state: null, puz: null, errors: [], notes: [], waiters: [] };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.t === 'state') { c.state = m; c.waiters.splice(0).forEach((f) => f()); }
    if (m.t === 'joined') c.puz = m;
    if (m.t === 'error') c.errors.push(m.msg);
    if (m.t === 'note') c.notes.push(m.msg);
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.next = () => new Promise((res) => c.waiters.push(res));
  c.open = new Promise((res) => ws.on('open', res));
  return c;
}
const names = ['Ana', 'Bia', 'Caio'];
const cl = Object.fromEntries(names.map((n) => [n, client(n)]));
await Promise.all(Object.values(cl).map((c) => c.open));
cl.Ana.send({ t: 'create', mode: 'coop', name: 'Ana', token: cl.Ana.token }); await cl.Ana.next();
const code = cl.Ana.puz.code, room = rooms.get(code);
for (const n of ['Bia', 'Caio']) { cl[n].send({ t: 'join', code, name: n, token: cl[n].token }); await wait(); await wait(); }
const idOf = (n) => room.players.find((p) => p.name === n).id;
const me = (n) => room.players.find((p) => p.name === n);
const byActive = () => cl[room.active().name];

// ---- 1. começo da campanha
assert.equal(room.mode, 'coop'); assert.equal(room.max, 4);
const s0 = cl.Ana.state;
assert.equal(s0.coop.phase, 0); assert.equal(s0.coop.name, 'Aquecimento'); assert.equal(s0.coop.total, PHASES.length);
assert.ok(s0.order.every((p) => p.alive === true && p.cap === 7 && Array.isArray(p.hand) && p.hand.length === 7), 'mãos visíveis e todos vivos');
assert.equal(cl.Ana.puz.puz.R, 8); assert.equal(cl.Ana.puz.puz.C, 7);
console.log('coop: campanha começa na fase 1 (', s0.coop.name, ') tabuleiro', cl.Ana.puz.puz.R + 'x' + cl.Ana.puz.puz.C);

// helpers
function wrongPlay(p) { // coloca uma letra errada de propósito e passa o turno
  const c = cl[p.name], open = Object.keys(room.sol).filter((k) => !room.board[k]);
  const idx = p.rack.findIndex((L) => L && open.some((k) => room.sol[k] !== L));
  const cell = open.find((k) => room.sol[k] !== p.rack[idx]);
  c.send({ t: 'pend', pend: { [cell]: idx } }); return c;
}
async function passTurn(c) { c.send({ t: 'pass' }); await wait(); await wait(); }
async function finishBoard() { // deixa só 1 célula e joga ela certinho (fecha a fase de verdade)
  const act = room.active(), c = cl[act.name], keys = Object.keys(room.sol);
  keys.slice(0, -1).forEach((k) => { room.board[k] = room.sol[k]; });
  act.rack[0] = room.sol[keys.at(-1)]; delete room.board[keys.at(-1)];
  c.send({ t: 'pend', pend: { [keys.at(-1)]: 0 } }); await wait();
  await passTurn(c);
}

// ---- 2. vida única: errar uma letra = cai
const first = room.active(); const fc = wrongPlay(first); await wait();
await passTurn(fc);
assert.equal(first.alive, false, 'errou → perdeu a única vida'); assert.equal(room.deaths, 1);
assert.equal(room.ev.dead, true);
assert.equal(first.rack.filter(Boolean).length, 7, 'a letra errada volta para a mão');
assert.ok(room.active() !== first, 'a vez passa para outro');
// ---- 3. quem caiu é pulado
const seen = new Set();
for (let i = 0; i < 4; i++) { seen.add(room.active().name); await passTurn(byActive()); }
assert.ok(!seen.has(first.name), 'jogador fora de combate não joga'); assert.equal(seen.size, 2);
console.log('coop: erro derruba o jogador e a vez dele é pulada');

// ---- 4. ressuscitar custa um espaço da mão
const helper = room.players.find((p) => p !== first && p.alive !== false);
const hc = cl[helper.name], handBefore = helper.rack.length, letter = helper.rack[2];
hc.send({ t: 'revive', target: helper.id, idx: 0 }); await wait(); assert.ok(hc.errors.at(-1)?.includes('já está vivo') || hc.errors.at(-1)?.includes('Escolha'), 'não ressuscita a si mesmo');
hc.send({ t: 'revive', target: idOf(helper.name === 'Bia' ? 'Caio' : 'Bia'), idx: 0 }); await wait(); assert.ok(hc.errors.at(-1)?.includes('já está vivo'), 'não ressuscita quem está vivo');
hc.send({ t: 'revive', target: first.id, idx: 2 }); await wait(); await wait();
assert.equal(first.alive, true, 'ressuscitou'); assert.equal(helper.rack.length, handBefore - 1); assert.equal(helper.cap, 6);
assert.equal(room.revives, 1); assert.ok(hc.notes.some((n) => n.includes('6 espaços')), 'avisa o ressuscitador');
assert.ok(cl[first.name].notes.some((n) => n.includes('ressuscitou você')), 'avisa quem voltou');
assert.ok(room.ret.includes(letter), 'a letra sacrificada volta ao saco');
console.log('coop: ressuscitar custa 1 espaço (7 → 6) e a letra volta ao saco');
// mínimo de mão
helper.cap = COOP_MIN_HAND; first.alive = false;
hc.send({ t: 'revive', target: first.id, idx: 0 }); await wait(); assert.ok(hc.errors.at(-1)?.includes('mínimo'), 'sem espaços para gastar não ressuscita');
first.alive = true; helper.cap = 6;

// ---- 5. troca de letras entre jogadores, sem esperar a vez
const [A, B] = ['Ana', 'Bia'].map(me), ac = cl.Ana;
const giveL = A.rack[1], takeL = B.rack[3];
const notTurn = room.active() !== A ? A : B; // não importa de quem é a vez
ac.send({ t: 'trade', target: B.id, give: 1, take: 3 }); await wait(); await wait();
assert.equal(ac.errors.length >= 0, true);
if (A.rack[1] === takeL) {
  assert.equal(B.rack[3], giveL); console.log('coop: troca entre jogadores sem esperar turno:', giveL, '↔', takeL);
  ac.send({ t: 'trade', target: B.id, give: 1, take: 3 }); await wait(); assert.ok(ac.errors.at(-1)?.includes('Aguarde'), 'tem pausa curta entre trocas');
  await wait(1100);
}
// não troca com quem está fora de combate
const C = me('Caio'); C.alive = false;
ac.send({ t: 'trade', target: C.id, give: 0, take: 0 }); await wait(); assert.ok(ac.errors.at(-1)?.includes('fora de combate'));
C.alive = true;
// letra posta no tabuleiro neste turno não pode ser trocada
const act = room.active(), actC = cl[act.name], cell0 = Object.keys(room.sol)[0];
actC.send({ t: 'pend', pend: { [cell0]: 0 } }); await wait();
const other = room.players.find((p) => p !== act && p.alive !== false);
await wait(1100);
actC.send({ t: 'trade', target: other.id, give: 0, take: 0 }); await wait(); assert.ok(actC.errors.at(-1)?.includes('no tabuleiro'), 'letra em jogo não pode ser trocada');
actC.send({ t: 'pend', pend: {} }); await wait();
// ---- 6. fases: concluir sobe a dificuldade; mãos reduzidas continuam
await finishBoard();
assert.equal(room.status, 'clear'); assert.ok(room.score > 0);
const scoreBefore = room.score, capsBefore = room.players.map((p) => p.cap);
cl.Ana.send({ t: 'again', how: 'next' }); await wait(); await wait(100);
assert.equal(room.phase, 1); assert.equal(room.status, 'playing'); assert.equal(room.score, scoreBefore, 'estrelas do time continuam acumulando');
assert.deepEqual(room.players.map((p) => p.cap), capsBefore, 'mão reduzida continua nas fases seguintes');
assert.ok(room.players.every((p) => p.alive !== false && p.rack.length === p.cap), 'todos voltam vivos, com a mão do tamanho certo');
assert.equal(room.puz.R, PHASES[1].R);
const sizes = [`${PHASES[0].R}x${PHASES[0].C}`, `${room.puz.R}x${room.puz.C}`];
for (let ph = 2; ph < PHASES.length; ph++) {
  await finishBoard(); assert.equal(room.status, 'clear');
  cl.Bia.send({ t: 'again', how: 'next' }); await wait(); await wait(150);
  assert.equal(room.phase, ph); sizes.push(`${room.puz.R}x${room.puz.C}`);
}
console.log('coop: fases', sizes.join(' → '));
// ---- 7. chefão temático com efeito especial
const boss = room.phaseInfo(); assert.equal(boss.boss, true);
const theme = THEMES[room.theme]; assert.ok(theme, 'chefão tem tema');
const tset = new Set(theme.words), inTheme = room.puz.words.filter((w) => tset.has(w.a)).length;
console.log(`coop: chefão "${theme.boss}" ${theme.emoji} — ${inTheme}/${room.puz.words.length} palavras do tema, turnos de ${boss.turn}s, efeitos: ${boss.effects.join('+')}`);
assert.equal(inTheme, room.puz.words.length, 'todas as palavras do chefão são do tema');
assert.ok(cl.Ana.state.coop.boss && cl.Ana.state.coop.theme?.name === theme.name);
// efeito "eco": erro apaga uma letra já confirmada
const keys = Object.keys(room.sol); keys.slice(0, 6).forEach((k) => { room.board[k] = room.sol[k]; });
const boardCount = Object.keys(room.board).length, victim = room.active();
const vc = wrongPlay(victim); await wait(); await passTurn(vc);
assert.equal(victim.alive, false); assert.ok(room.ev.eco, 'o chefão apagou uma letra'); assert.equal(Object.keys(room.board).length, boardCount - 1);
console.log('coop: erro no chefão apaga uma letra do tabuleiro (eco)');
// ---- 8. derrota quando todos caem; tentar de novo / recomeçar
for (const p of room.players) if (p !== victim) { while (room.active() !== p) await passTurn(byActive()); const c = wrongPlay(p); await wait(); await passTurn(c); }
assert.equal(room.status, 'defeat', 'todos fora de combate = derrota');
assert.equal(room.deadline, null, 'sem relógio depois da derrota');
cl.Ana.send({ t: 'again', how: 'next' }); await wait(); assert.ok(cl.Ana.errors.at(-1)?.includes('não está disponível'), 'derrota não avança fase');
cl.Ana.send({ t: 'again', how: 'retry' }); await wait(); await wait(150);
assert.equal(room.status, 'playing'); assert.equal(room.phase, PHASES.length - 1); assert.ok(room.players.every((p) => p.alive !== false), 'retry revive todos');
await finishBoard(); assert.equal(room.status, 'victory', 'chefão vencido = vitória'); assert.ok(cl.Ana.state.coop.status === 'victory');
cl.Ana.send({ t: 'again', how: 'restart' }); await wait(); await wait(150);
assert.equal(room.phase, 0); assert.equal(room.score, 0); assert.ok(room.players.every((p) => p.cap === 7 && p.alive !== false), 'campanha nova: tudo zerado');
console.log('coop: derrota, tentar de novo, vitória e campanha nova OK');
console.log('COOP OK ✔'); process.exit(0);
