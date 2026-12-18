# Lanche do Zé — site demonstrativo de lanchonete

Site demonstrativo de portfólio pra vender a lanchonetes: cardápio online,
carrinho, pedido pra retirada/entrega sem cadastro, painel do dono com
pedidos, faturamento por dia/semana/mês e Pix preparado (desligado por
padrão). Conteúdo de exemplo ("Lanche do Zé") — ao fechar um cliente,
troque nome, cardápio, preços e dados no painel `/admin`.

**Stack:** HTML/CSS/JS vanilla + Netlify Functions (API) + Neon Postgres.
Login só do dono; cliente pede sem conta. Total do pedido é calculado no
servidor a partir dos preços do banco.

## Como colocar no ar

### 1. Banco no Neon
1. Crie conta em <https://neon.tech> e um projeto na região **São Paulo
   (`aws-sa-east-1`)** — ela existe no gratuito e a região **não dá pra
   trocar depois** de criar o projeto.
2. Use o compute **principal (read-write)**. NÃO crie/use réplica somente
   leitura (selo **RO**): com ela o site lê o cardápio, mas todo pedido e
   login falha ao gravar.
3. No projeto, abra **SQL Editor**, cole o conteúdo de
   [`db/schema.sql`](db/schema.sql) inteiro e rode. Ele cria as tabelas e o
   cardápio de exemplo. É idempotente: rodar de novo não apaga dados.
4. Clique em **Connect**, deixe **Connection pooling** ligado e copie a
   **connection string completa** (seletor "Connection string", não
   "Parameters only"). Ela começa com `postgresql://` e tem `-pooler` no
   meio do endereço. O `PGHOST` sozinho NÃO serve.

### 2. Site no Netlify
1. **Add new site → Import an existing project → GitHub** e escolha o
   repositório. As configurações vêm do `netlify.toml`.
2. Em **Environment variables**, cadastre:
   - `DATABASE_URL` — a connection string completa do Neon (cole direto lá,
     nunca em chat/print; ela contém a senha do banco)
   - `SETUP_TOKEN` — um código secreto longo inventado por você
   - `SHOP_SLUG` (opcional) — `lanche-do-ze`
3. **Deploy**. Depois abra o site e confira se o cardápio carregou.

### 3. Criar o login do dono
1. Abra `https://SEU-SITE.netlify.app/admin` digitando o endereço direto
   (não há botão de login na página pública, de propósito: cliente não
   precisa ver acesso do dono). Salve nos favoritos.
2. Preencha nome, e-mail, senha (mín. 8) e o `SETUP_TOKEN`
3. Depois disso o cadastro fecha pra sempre. Pode apagar/rotacionar o
   `SETUP_TOKEN` no Netlify.

> **Banco criado antes da foto do produto?** Rode esta linha no SQL Editor
> do Neon (uma vez só) pra adicionar a coluna da foto:
>
> ```sql
> ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '';
> ```
>
> A foto de cada produto é editável no `/admin`, aba Cardápio, de dois
> jeitos: **Enviar foto** (escolhe a imagem do celular/computador) ou
> colar uma URL http/https. Confira a prévia e clique em Salvar; pra
> tirar a foto, use **Remover foto** (o cardápio volta pro desenho padrão).
>
> A foto enviada não vai pra nenhum serviço externo: o navegador
> redimensiona pra no máximo 1000px e comprime pra JPEG antes de salvar,
> e ela fica guardada na própria coluna `image_url` do banco Neon
> (limite de ~600 mil caracteres por foto, que a compressão respeita).
> Como cada foto comprimida ocupa só algumas dezenas de KB, o banco
> gratuito (1 GB) comporta centenas de fotos de produto sem custo.

### 4. Testar de ponta a ponta
Faça um pedido como cliente na página pública (dentro do horário de
funcionamento), veja ele cair na aba **Pedidos** do `/admin`, avance o
status até concluir e confira o valor na aba **Faturamento** (filtro Dia).

## Pix: como ligar depois da venda

O Pix vem **desligado** no demonstrativo. Pra ligar com os dados do cliente:

1. No `/admin`, aba **Loja → Pix**: escolha "Ligado" e preencha chave Pix,
   nome do recebedor e cidade do cliente. Salve.
2. Pronto: no checkout aparece a opção Pix e, ao enviar o pedido, o cliente
   vê o **QR Code** e o **copia-e-cola** já com o valor total.

⚠️ **A confirmação é manual.** Não há webhook de banco: o pedido nasce
`payment_status = pending` e o dono confere no app do banco e clica em
**"Marcar como pago"** na aba Pedidos. Se um dia quiser confirmação
automática, o caminho é um provedor com webhook (ex.: Mercado Pago) com as
credenciais do cliente em variáveis de ambiente — nunca no código.

## Limites do gratuito (conferido nas docs oficiais)

- **Neon Free:** até 100 projetos, 1 GB por projeto. O compute dorme após
  ~5 min sem uso e **acorda sozinho** na próxima consulta (menos de 1s) —
  não pausa igual ao Supabase. Se estourar a cota mensal, suspende até o
  mês seguinte em vez de cobrar.
- **Netlify Free (contas novas, plano por créditos):** 300 créditos/mês
  compartilhados entre **todos** os sites da conta, com limite duro e sem
  cobrança surpresa. O gargalo não é visita: é **deploy de produção, que
  custa 15 créditos cada** (~20/mês somando todos os demonstrativos; se
  acabar, todos os sites da conta pausam até o ciclo seguinte).
  **Deploy Preview e branch deploy custam 0**: teste em preview e só
  publique em produção agrupando mudanças.
- Pra um cliente real com movimento, o caminho é subir o plano do
  Neon/Netlify ou migrar o banco dele pra uma conta própria.

## Estrutura

```
index.html / app.js      página pública: cardápio, carrinho, checkout
admin.html / admin.js    painel do dono em /admin (sem link na página pública)
styles.css               visual (cores quentes, responsivo)
netlify/functions/api.mjs  API: /api/shop, /api/orders, /api/auth/*, /api/owner/*
lib/logic.mjs            lógica pura (totais, Pix/CRC16, faturamento, fuso)
lib/auth.mjs             senha scrypt + sessão com hash no banco
db/schema.sql            tabelas + seed (multi-loja por slug)
tests/logic.test.mjs     npm test (não precisa de banco)
```

## Segurança (resumo)

- Só o dono logado altera cardápio/preços/loja e vê pedidos/faturamento;
  toda rota do dono valida a sessão e o `shop_id` no servidor.
- Cadastro do dono só com `SETUP_TOKEN` e fecha após o primeiro dono.
- Preços, nomes e total do pedido são gravados no ato, calculados no
  servidor — mudar o cardápio depois não altera pedido antigo.
- Anti-abuso no pedido público: telefone válido e teto por telefone/IP.
- A chave Pix fica no banco e o QR é gerado no servidor; a página pública
  só sabe se o Pix está ligado ou não.
