# CruzaXdinha

Palavras cruzadas cooperativas por turnos para 2 a 4 pessoas, com salas, apelidos, gatinho e cachorrinho chibi, sons suaves e pontos.
As **palavras e dicas vêm de uma API própria**: você alimenta o banco e o servidor monta grades novas sozinho, sem mexer no código.

```
public/index.html   → o jogo (cliente)
server.js           → servidor HTTP + WebSocket + API de palavras
lib/generator.js    → gera a grade (10×8) a partir do banco
lib/rooms.js        → regras do jogo, no servidor (o cliente nunca recebe as respostas)
lib/words.js        → banco SQLite e validação das palavras
data/seed-words.json→ 575 palavras iniciais
```

## Rodar no seu computador

```bash
npm install
cp .env.example .env        # e troque a API_KEY
export $(grep -v '^#' .env | xargs)
npm start                   # http://localhost:3000
npm test                    # teste de ponta a ponta (API + sala + partida completa)
```

Na primeira vez, com o banco vazio, o servidor carrega sozinho as 575 palavras iniciais (`data/seed-words.json`).

Abra duas abas, crie uma sala numa e entre pelo código (ou pelo link do botão **Convidar**) na outra.

**Dois modos** (escolhidos ao criar a sala):
- **Dupla:** 2 jogadores, tabuleiro 10×8 (cerca de 9 palavras).
- **Turma:** de 2 a 4 jogadores, tabuleiro maior 13×9 (cerca de 13 palavras, mais longas). Pode começar com 2 e entrar mais gente com o código. Cada jogador ganha um bichinho: gato, cachorro, coelho ou urso.

**Estrelas ⭐:** 10 por letra certa, +50 por palavra completa, bônus de sequência para turnos sem erro e **+30 de "mão limpa"** quando o jogador gasta toda a mão (3 letras ou mais, todas certas) no mesmo turno. No fim da cruzada aparece o ranking de quem coletou mais estrelas (com medalhas e empate). **A cada rodada nova, todas as estrelas e a sequência voltam a zero**, para ninguém começar com vantagem.

Cada palavra completada dispara uma comemoração: som de fanfarra com aplausos, letras douradas ondulando, faixa com a palavra e o nome de quem fechou, confete e flash de luz. As estrelas da equipe são somadas, e cada jogador vê também a própria contagem.

**Tempo por turno:** cada jogador tem **1 min 30 s** por turno (o servidor controla o relógio, então não dá para burlar). Se o tempo acabar, a vez passa sozinha, as letras ainda não confirmadas voltam para a mão e a sequência de acertos zera. Quem estoura o tempo 2 vezes seguidas fica marcado como ausente (💤) e passa a ter só 20 s por turno até voltar a jogar. Com um jogador só na sala o relógio não corre. Dá para mudar com `TURN_SECONDS` e `AFK_SECONDS`.

Quando a cruzada fecha, aparece a tela de fim com **Jogar de novo** (gera outro tabuleiro na mesma sala, com as estrelas zeradas, e evita repetir as palavras do anterior quando o banco é grande o bastante) e **Sair da sala** (libera a vaga; sala vazia é apagada).

## API de palavras

Todas as rotas de escrita exigem o cabeçalho `x-api-key: SUA_CHAVE`.

| Método | Rota | O que faz |
|---|---|---|
| GET | `/api/stats` | Quantas palavras há no banco (público) |
| POST | `/api/words` | Cadastra uma lista `[{"answer","clue"}]` (até 2000 por envio) |
| GET | `/api/words?status=pending&q=carta&limit=100` | Lista/busca |
| PATCH | `/api/words/:id` | Edita resposta, dica ou `status` (`approved`, `pending`, `rejected`) |
| POST | `/api/words/approve-pending` | Aprova todas as pendentes |
| DELETE | `/api/words/:id` | Apaga |

```bash
curl -X POST "$SERVER/api/words" -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '[{"answer":"Ceará","clue":"Estado de Fortaleza"},{"answer":"sertão","clue":"Região seca do Nordeste"}]'
```

**Validação automática:** a resposta é normalizada (acentos saem, vira maiúscula) e precisa ter 3 a 8 letras; a dica, 3 a 60 caracteres e sem conter a resposta; combinações repetidas são ignoradas. O que for recusado volta em `rejected` com o motivo.

**Revisão:** com `AUTO_APPROVE=false`, tudo que chega fica `pending` e só entra nas grades depois de aprovado.

### Alimentar com o Claude

1. Abra `data/prompt-para-claude.md`, cole no Claude e salve a resposta (JSON) como `palavras.json`.
2. `SERVER=https://seu-app API_KEY=... node scripts/feed.js palavras.json`

Cada sala nova sorteia palavras do banco e gera uma grade diferente. Com menos de ~40 palavras distintas as grades se repetem; com 200+ quase nunca.

## Modo Coop (campanha em equipe)

Terceira opção ao criar a sala: **🤝 Coop**, de 1 a 4 jogadores, sem ranking. As estrelas são do time.

- **Vida única:** quem coloca uma letra errada ao passar o turno cai (💀). Quem caiu perde a vez até ser ressuscitado. Se todos caírem, é derrota.
- **Ressurreição:** qualquer jogador vivo pode ressuscitar um colega a qualquer momento, **sacrificando 1 espaço da própria mão** (7 → 6 → 5 → 4 → 3). Com 3 espaços ninguém mais ressuscita. A letra sacrificada volta ao saco, e a mão menor vale para as próximas fases.
- **Troca entre jogadores:** as mãos são abertas. Com **🔁 Trocar com amigo** você escolhe uma letra sua e uma letra do colega e a troca é imediata, sem esperar turno (intervalo de 5 s; não vale com colega caído nem com letra já colocada no tabuleiro).
- **Fases com dificuldade crescente:** 1 Aquecimento (8×7, palavras curtas, 120 s) → 2 Trilha (9×8, 105 s) → 3 Montanha (10×8, 90 s) → 4 Tempestade (12×9, palavras longas, 75 s) → 5 **Chefão** temático (Ciência, Natureza, História ou Artes, sorteado por campanha). No chefão os turnos têm 60 s e cada erro **apaga uma letra já confirmada** do tabuleiro (efeito "eco"). Ao fechar uma fase todos voltam à vida; a mão reduzida continua.
- **Estrelas do time:** 10 por letra, +50 por palavra, bônus de mão limpa e de sequência, mais bônus ao concluir cada fase.
- **Fim:** vitória no chefão dá medalha pelo número de quedas (0 = ouro, até 2 = prata, mais = bronze). Na derrota dá para tentar a fase de novo ou recomeçar a campanha.
- Os temas do chefão ficam em `data/themes.json` (listas de respostas que já existem no banco).

## Publicar na web

O servidor precisa de um **disco persistente** para o arquivo SQLite (senão o banco e as salas somem ao reiniciar). Confira nos sites das hospedagens os planos e preços atuais, que mudam.

- **Render / Railway / Fly.io:** crie um *Web Service* a partir deste repositório (Dockerfile incluso), monte um disco em `/data` e defina `API_KEY`, `DB_PATH=/data/cruzadas.db`. A porta vem da variável `PORT`.
- **VPS própria:** `docker build -t cruzaxdinha . && docker run -d -p 80:3000 -v cruzaxdinha-data:/data -e API_KEY=... cruzaxdinha`.
- Depois do deploy, as 575 palavras iniciais entram sozinhas. Para acrescentar mais, rode o `feed.js` apontando para o endereço novo.

Use sempre HTTPS (as hospedagens acima já entregam). O jogo usa `wss://` automaticamente.

## Segurança e limites

- Só a rota de palavras exige chave. **Não** coloque a `API_KEY` no navegador.
- Quem joga se identifica por um código aleatório guardado no navegador (sem senha). Serve para reconectar na mesma sala, não é uma conta.
- Há limite de mensagens por segundo, de tamanho e de salas (`MAX_ROOMS`). Salas paradas há 7 dias são apagadas.
- Cada sala aceita 2 jogadores (Dupla) ou 4 (Turma); quem entra depois só assiste. Criar uma sala Turma leva cerca de 1 a 2 segundos, porque o servidor monta a grade na hora.
- O apelido é visível para quem estiver na sala.

## Ideias para depois

Contas de usuário, grades ainda maiores (mude `R`/`C` em `lib/generator.js`), categorias de palavras, ranking, tela de administração para aprovar palavras.
