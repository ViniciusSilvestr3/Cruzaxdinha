# Prompt para o Claude gerar palavras e dicas

Cole isto no Claude (troque o tema e a quantidade) e salve a resposta como `palavras.json`.
Depois envie com `node scripts/feed.js palavras.json`.

---

Crie **60 palavras de cruzadas em português do Brasil** sobre o tema: **geografia e história do Brasil**.

Regras:
- Responda **somente com JSON**, uma lista de objetos: `[{"answer":"CARTA","clue":"Magna __, documento de 1215"}]`.
- `answer`: de 3 a 8 letras, só letras (sem espaços, hífen ou números). Acentos podem ser omitidos.
- `clue`: de 3 a 60 caracteres, estilo revista Coquetel: indireta, com cultura, expressões ou trocadilhos. Evite definição seca de dicionário.
- A dica **não pode conter a própria resposta**.
- Dificuldade: **média a difícil**. Prefira vocabulário menos óbvio (sinônimos, conceitos, nomes próprios conhecidos, termos de ciência e cultura) e dicas que exijam pensar, não só reconhecer.
- Misture tamanhos (3, 4, 5, 6, 7 e 8 letras) e letras variadas. Inclua várias palavras curtas com vogais, que ajudam a grade fechar.
- Não repita respostas. Não copie dicas de revistas ou jogos existentes: escreva dicas originais.
