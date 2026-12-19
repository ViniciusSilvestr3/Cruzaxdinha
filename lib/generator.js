// Gerador de grades de palavras cruzadas "estilo revista": cada palavra começa logo depois de uma casa de dica.
// Estados da célula: E vazia, X reservada (não pode ter letra), C casa de dica, L letra.
const DIR = { A: [0, 1], D: [1, 0] };

function shuffle(arr, rnd) {
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}

function attempt(words, R, C, rnd, bias = 1) {
  const g = Array.from({ length: R }, () => Array(C).fill('E'));
  const ch = Array.from({ length: R }, () => Array(C).fill(''));
  const own = Array.from({ length: R }, () => Array.from({ length: C }, () => new Set()));
  const placed = [];
  const used = new Set();
  const inb = (r, c) => r >= 0 && r < R && c >= 0 && c < C;

  function valid(w, r, c, d) {
    const [dr, dc] = DIR[d], n = w.length, cr = r - dr, cc = c - dc;
    if (!inb(cr, cc) || (g[cr][cc] !== 'E' && g[cr][cc] !== 'X')) return null;
    const er = r + n * dr, ec = c + n * dc;
    if (inb(er, ec) && g[er][ec] === 'L') return null;
    if (!inb(r + (n - 1) * dr, c + (n - 1) * dc)) return null;
    let cross = 0;
    for (let i = 0; i < n; i++) {
      const rr = r + i * dr, c2 = c + i * dc, s = g[rr][c2];
      if (s === 'L') {
        if (ch[rr][c2] !== w[i] || own[rr][c2].has(d)) return null;
        cross++;
      } else if (s === 'E') {
        for (const sg of [-1, 1]) { const nr = rr + sg * dc, nc = c2 + sg * dr; if (inb(nr, nc) && g[nr][nc] === 'L') return null; }
      } else return null;
    }
    return cross;
  }
  function put(w, q, r, c, d) {
    const [dr, dc] = DIR[d], n = w.length;
    g[r - dr][c - dc] = 'C';
    const er = r + n * dr, ec = c + n * dc;
    if (inb(er, ec) && g[er][ec] === 'E') g[er][ec] = 'X';
    for (let i = 0; i < n; i++) { const rr = r + i * dr, c2 = c + i * dc; g[rr][c2] = 'L'; ch[rr][c2] = w[i]; own[rr][c2].add(d); }
    used.add(w); placed.push({ r, c, d, a: w, q });
  }

  let guard = 0;
  while (guard++ < 400) {
    const cand = shuffle(words.filter((x) => !used.has(x.a)), rnd);
    if (!cand.length) break;
    if (!placed.length) {
      const mid = cand.filter((x) => x.a.length >= 5 && x.a.length <= 7);
      const pick = (mid.length ? mid : cand)[Math.floor(rnd() * (mid.length || cand.length))];
      const d = rnd() < 0.5 ? 'A' : 'D';
      const r = d === 'A' ? 1 + Math.floor(rnd() * 4) : 1, c = d === 'A' ? 1 : 1 + Math.floor(rnd() * 5);
      if (valid(pick.a, r, c, d) !== null) put(pick.a, pick.q, r, c, d);
      continue;
    }
    let best = null, bs = -1;
    // amostra com preferência por palavras longas (mais difíceis); se não couber nada, tenta o banco inteiro
    const ranked = cand.map((x) => [bias * x.a.length + rnd() * 3.5, x]).sort((a, b) => b[0] - a[0]).map((e) => e[1]);
    for (const pool of [ranked.slice(0, 30), cand]) {
      for (const x of pool) {
        for (const d of ['A', 'D']) for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
          const v = valid(x.a, r, c, d);
          if (v === null || v === 0) continue;
          const sc = v * 10 + bias * x.a.length * rnd() * 4; // bias>0 favorece palavras longas, <0 as curtas
          if (sc > bs) { bs = sc; best = { x, r, c, d }; }
        }
      }
      if (best) break;
    }
    if (!best) break;
    put(best.x.a, best.x.q, best.r, best.c, best.d);
  }
  return { placed, g, ch };
}

/** Confere se toda sequência de 2+ letras é uma palavra colocada (sem palavras "acidentais"). */
function check({ placed, g, ch }, R, C) {
  const ws = new Map(placed.map((p) => [`${p.r},${p.c},${p.d}`, p.a]));
  for (let r = 0; r < R; r++) {
    let c = 0;
    while (c < C) {
      if (g[r][c] !== 'L') { c++; continue; }
      let e = c; while (e < C && g[r][e] === 'L') e++;
      if (e - c >= 2 && ws.get(`${r},${c},A`) !== ch[r].slice(c, e).join('')) return false;
      c = e;
    }
  }
  for (let c = 0; c < C; c++) {
    let r = 0;
    while (r < R) {
      if (g[r][c] !== 'L') { r++; continue; }
      let e = r; while (e < R && g[e][c] === 'L') e++;
      let s = ''; for (let x = r; x < e; x++) s += ch[x][c];
      if (e - r >= 2 && ws.get(`${r},${c},D`) !== s) return false;
      r = e;
    }
  }
  return true;
}

/**
 * bank: Map<resposta, dicas[]>. Retorna {R, C, words:[{r,c,d,a,q}], letters} ou null.
 */
export function generate(bank, { R = 10, C = 8, tries = 200, minLetters = 36, rnd = Math.random, bias = 1, filter = null } = {}) {
  const words = [];
  for (const [a, clues] of bank) if (!filter || filter(a)) words.push({ a, q: clues[Math.floor(rnd() * clues.length)] });
  let best = null;
  for (let t = 0; t < tries; t++) {
    const res = attempt(words, R, C, rnd, bias);
    if (!check(res, R, C)) continue;
    const letters = res.g.flat().filter((s) => s === 'L').length;
    if (!best || letters > best.letters) best = { R, C, words: res.placed, letters };
    if (best.letters >= minLetters + 6) break;
  }
  return best && best.letters >= minLetters ? best : null;
}
