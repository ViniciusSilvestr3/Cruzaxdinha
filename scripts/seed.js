// Importa data/seed-words.json (ou o arquivo passado como argumento) para o banco.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, insertWords, stats } from '../lib/words.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || path.join(dir, '..', 'data', 'seed-words.json');
const db = openDb(process.env.DB_PATH || path.join(dir, '..', 'data', 'cruzadas.db'));
const r = insertWords(db, JSON.parse(fs.readFileSync(file, 'utf-8')), 'approved');
console.log(`inseridas: ${r.inserted}, repetidas: ${r.duplicates}, rejeitadas: ${r.rejected.length}`);
r.rejected.forEach((x) => console.log(' -', JSON.stringify(x.item), '→', x.reason));
console.log('banco:', stats(db));
