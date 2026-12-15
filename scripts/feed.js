// Envia um arquivo JSON de palavras para um servidor já no ar.
// Uso: SERVER=https://meu-app.onrender.com API_KEY=xxxx node scripts/feed.js palavras.json
import fs from 'node:fs';

const server = (process.env.SERVER || 'http://localhost:3000').replace(/\/$/, '');
const key = process.env.API_KEY;
const file = process.argv[2];
if (!key || !file) { console.error('Uso: SERVER=... API_KEY=... node scripts/feed.js arquivo.json'); process.exit(1); }

let items = JSON.parse(fs.readFileSync(file, 'utf-8'));
if (!Array.isArray(items)) items = items.words;
for (let i = 0; i < items.length; i += 500) {
  const res = await fetch(`${server}/api/words`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(items.slice(i, i + 500)) });
  const out = await res.json();
  if (!res.ok) { console.error('Erro', res.status, out); process.exit(1); }
  console.log(`lote ${i / 500 + 1}: inseridas ${out.inserted}, repetidas ${out.duplicates}, rejeitadas ${out.rejected.length}`);
  out.rejected.forEach((r) => console.log('  -', JSON.stringify(r.item), '→', r.reason));
}
console.log('banco agora:', await (await fetch(`${server}/api/stats`)).json());
