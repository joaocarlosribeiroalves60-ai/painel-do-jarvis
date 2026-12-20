# Painel do Jarvis (versão externa com link + senha)

Dashboard do João pra abrir no celular do pai: saldo estilo Kiwify, vídeos/views,
leads por etapa, financeiro com Pix, aprovações com um toque e chat de ordens.
Menu lateral, badges por aba que somem ao abrir a aba, atualização a cada 10 min.

## Rodar local
`node server.js` (sem dependências). Porta via `PORT` (padrão 3000).

## Publicar (Render free, mesma rota da parede de seguidores)
1. Criar repo público `painel-do-jarvis` no GitHub do João (joaocarlosribeiroalves60-ai,
   login "Sign in with Google") e subir estes arquivos (server.js, seed.json,
   package.json, public/index.html, README.md, .gitignore) na branch `main`.
2. No Render (conta do e-mail 449, já existe — não recriar): New → Web Service →
   Public Git Repository → URL do repo. Runtime Node, Build Command vazio (ou
   `npm install`), Start Command `node server.js`, plano Free.
3. Environment: `JARVIS_TOKEN` = valor de `.jarvis-token` (arquivo local, fora do git).
   Opcional: `PAINEL_SENHA` (se não definir, o João cria a senha no primeiro acesso)
   e `SESSION_SECRET` (qualquer texto longo aleatório).
4. Deploy. URL fica `https://painel-do-jarvis.onrender.com` (ou nome parecido).
   Free dorme sem uso: primeira abertura pode levar ~50s.

## Senha do João
Sem `PAINEL_SENHA`, o primeiro acesso mostra "cria tua senha" e guarda o hash
(scrypt) em `state.json`. Ele deve criar a senha logo após o deploy, antes de
compartilhar o link. Login tem rate-limit (5 erros = 10 min bloqueado) e sessão
por cookie HttpOnly de 30 dias. Tudo (dados, Pix, chat) fica atrás da senha.

## Fila do Jarvis (ordens e aprovações)
- `GET /api/fila` com header `x-jarvis-token: <JARVIS_TOKEN>` → itens pendentes
  (ordens do chat e decisões de aprovação com os textos exatos).
- `POST /api/fila/<id>/executado` (token) com `{"resposta": "..."}` → marca
  executado e posta a resposta no chat do painel (badge em Conversar).
- `POST /api/dados` (token) com qualquer seção (`videos`, `leads`, `financeiro`,
  `aprovacoes`, `rodando`, `filaVideos`, `mensagem`, `aviso`) → atualiza o painel
  e acende o badge da aba certa. Nunca apaga o Pix cadastrado.

## Limitação conhecida
Render free tem disco efêmero: restart/redeploy volta pros dados de `seed.json`
(senha criada no primeiro acesso e fila pendente se perdem). Mitigação: definir
`PAINEL_SENHA` no Render e o Jarvis ler a fila com frequência (a cada 10 min,
junto da atualização) e regravar dados via `/api/dados`.
