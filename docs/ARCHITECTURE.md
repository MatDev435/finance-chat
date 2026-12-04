# Arquitetura do Finance Chat

## Visão geral

Um único processo Node.js, sem framework de backend nem de frontend, sem etapa de build e sem Docker:

```text
navegador ── HTTP ──> src/server.js ─> src/app.js (rotas)
                                          ├─ auth.js        (usuários, sessões)        ─┐
                                          ├─ mfa.js / totp.js / passkeys.js (2º fator) ─┤
                                          ├─ user-store.js  (conexão e preferências)  ─┴─> SQLite (better-sqlite3)
                                          ├─ handoff.js (entrada do app pelo navegador, em memória)
                                          ├─ chat.js (despacho) ─ parser.js / parse-check.js / drafts.js / search.js
                                          │      └─ ai/ (opcional) ─ interpreter.js ─ openai-client.js ─> api.openai.com
                                          ├─ validation.js / transaction-mapping.js / budget-operations.js
                                          └─ actual.js (fila exclusiva) ─> @actual-app/api ─> servidor Actual do usuário
```

O mesmo processo serve o frontend estático (`public/`) e a API (`/api/*`) na mesma origem.

## Backend (`src/`)

| Arquivo | Responsabilidade |
| --- | --- |
| `server.js` | Ponto de entrada: valida a configuração, instala o timeout do `fetch`, importa a API do Actual, abre o banco, inicia o HTTP e encerra de forma limpa no `SIGTERM`. |
| `app.js` | `createApp()`: tabela de rotas, autenticação das rotas, CSRF, limites de tentativas e mapeamento de erros. As rotas do chat delegam para `chat.js`. |
| `chat.js` | Despacho de cada mensagem: parser primeiro, verificação de completude, IA opcional, prévias simples e em lote, rascunhos, confirmação e desfazer. |
| `chat-text.js` | Todos os textos do chat, montados por templates a partir de dados validados. |
| `parse-check.js` | `isCompleteParse`: recusa resultados do parser que podem ter engolido outro lançamento ou pergunta (só no modo IA). |
| `drafts.js` | Lançamentos interpretados pela IA antes da prévia: resolução de categorias, campos que faltam, atualizações (só de campos que faltam), regras de divisão. |
| `conversation.js` | Contextos curtos por usuário e conta: rascunho pendente e filtros da última busca (15 minutos, em memória). |
| `search.js`, `periods.js` | Busca de transações pela AQL do Actual (beneficiário, notas, categoria, valores), restrita à conta da conversa; períodos convertidos em datas. |
| `summary.js` | Resumo do mês: totais e maiores despesas da conta (AQL) e o orçamento do mês (`getBudgetMonth`), só leitura. |
| `desktop-downloads.js` | Instaladores do app para computador em `DESKTOP_DIR`: listagem com SHA-256 e entrega segura (`/downloads/<nome>`). |
| `ai/models.js`, `ai/pricing.js` | Modelos oferecidos (GPT-6 com Structured Outputs) e tabela de preços versionada. |
| `ai/store.js` | Configuração de IA por usuário (chave cifrada) e registro de consumo. |
| `ai/openai-client.js` | Cliente HTTP da Responses API e da listagem de modelos, com erros mapeados e leitura do uso de tokens. |
| `ai/plan-schema.js`, `ai/plan.js`, `ai/interpreter.js` | Contrato com o modelo (instruções fixas e JSON Schema), validação do plano e a chamada única por interpretação. |
| `http.js` | Utilitários HTTP: JSON com limite de tamanho, cookies, IP do cliente, detecção de HTTPS, cabeçalhos de segurança, arquivos estáticos. |
| `config.js` | Lê e valida variáveis de ambiente. Recusa iniciar sem `APP_SECRET`. |
| `db.js` | Abre o SQLite (WAL, chaves estrangeiras, permissão 600) e aplica as migrações. |
| `auth.js` | Hash `scrypt`, access token HMAC, sessões com refresh token rotativo e detecção de reuso. |
| `totp.js` | TOTP (RFC 6238): chave Base32, códigos com tolerância de um passo e sem reuso, URI `otpauth://` e QR code em SVG. |
| `mfa.js` | App autenticador de cada usuário (chave cifrada, ativação confirmada por código), códigos de recuperação (HMAC) e tíquetes assinados do segundo passo do login. |
| `passkeys.js` | Passkeys (WebAuthn via `@simplewebauthn/server`): domínio de cada requisição, desafios de uso único, cadastro, login sem senha, segundo passo e confirmações. |
| `handoff.js` | Pedidos de entrada do app para computador pelo navegador (id público, token de consulta, código de conferência; 5 minutos, uso único). |
| `rate-limit.js` | Contador em memória com janela fixa e memória limitada. |
| `secrets.js` | AES-256-GCM com chave derivada da `APP_SECRET` (HKDF) e dados vinculados ao usuário e ao campo. |
| `user-store.js` | Conexão de cada usuário com o Actual (cifrada) e preferências (conta padrão e tema). Valida o formulário de conexão. |
| `actual.js` | Gerenciador da API do Actual: fila exclusiva, troca de contexto por usuário, cache por usuário, mensagens de erro claras. |
| `budget-operations.js` | Operações sobre o orçamento aberto: listar contas, preparar a prévia (simples ou de itens da IA), gravar a transação confirmada ou o lote, desfazer uma transação ou um lote inteiro. |
| `accounts.js` | Regras de conta: só contas abertas e dentro do orçamento; seleção estritamente por ID. |
| `parser.js` | Parser determinístico de comandos e perguntas em português. |
| `validation.js` | Valida conta (por ID) e categoria (por nome) contra o orçamento. |
| `transaction-mapping.js` | Converte o comando para o formato do Actual (centavos, `payee_name`, `notes`). |
| `budget-availability.js`, `category-queries.js` | Consultas de saldo por categoria. |
| `goals.js` | Meta de longo prazo de uma categoria: lê `categories.goal_def` (template do tipo `goal`) pela AQL, com `zero_budgets`/`reflect_budgets.long_goal` como alternativa, e calcula progresso e valor mensal. Só leitura. |
| `undo.js` | Última confirmação de cada conversa (uma transação ou um lote completo), desfazível por 10 minutos, de uso único (em memória). |
| `pending.js` | Prévias (simples ou lotes) aguardando confirmação: em memória, uma por usuário e conta, com ID de uso único e expiração. |
| `backup.js` | Backup online do SQLite com rotação. |
| `fetch-timeout.js` | Prazo de 60 s para todo `fetch`. |

## A API do Actual é um singleton

O `@actual-app/api` mantém **um servidor e um orçamento abertos por processo**: `init()` define o servidor e o diretório de dados, e `downloadBudget()` abre um orçamento. Para atender vários usuários com segurança, `actual.js`:

1. executa **todas** as operações numa fila exclusiva, e só libera a fila quando a operação termina de fato;
2. antes de cada operação, compara a conexão do usuário (servidor, arquivo e credenciais) com a que está aberta. Se for diferente, executa `shutdown()`, `init()` e `downloadBudget()`;
3. usa um diretório de cache por usuário: `DATA_DIR/actual/<id do usuário>/`;
4. fecha o orçamento após qualquer falha do Actual, para que a próxima operação reconecte do zero.

Com cache local, reabrir um orçamento é barato: a API carrega o arquivo local e sincroniza. Por isso a troca de contexto entre usuários custa pouco numa instalação pessoal ou familiar. Como as operações são serializadas, um servidor Actual lento atrasa os demais usuários, no máximo até o prazo de 60 s do `fetch`.

Medições com servidores Actual 26.9.0 locais (Node 24, orçamentos de teste com 8 contas e 30 categorias):

| Situação | Memória (RSS) | Tempo por requisição |
| --- | --- | --- |
| Processo ocioso (API carregada) | ~120 MB | (não se aplica) |
| Um usuário com o orçamento aberto | ~165–180 MB | ~4 ms (listar contas, com sync) |
| Alternância contínua entre dois usuários em servidores diferentes | estabiliza em ~290 MB, sem crescimento após 300 trocas | ~80 ms (troca de contexto) |

Cada troca de contexto faz login e sincronização no servidor Actual do usuário. O servidor Actual limita cada IP a 500 requisições por minuto, um volume muito acima do uso real de um chat pessoal.

## Fluxo de uma transação

1. `POST /api/chat/preview` com `{ accountId, message }`: o parser interpreta a mensagem; dentro da fila, o Finance Chat sincroniza, valida a conta (por ID) e a categoria e monta a transação. **Nada é gravado.** A prévia fica em memória com um `pendingId` aleatório.
2. `POST /api/chat/confirm` com `{ pendingId }`: a prévia é **removida antes** da gravação (não há duplicata em confirmações repetidas), conta e categoria são revalidadas com dados recém-sincronizados, a transação é gravada com `addTransactions()` e o orçamento é sincronizado.
3. Se a sincronização depois da gravação falhar, a resposta informa que a transação ficou na cópia local e será enviada na próxima sincronização. Não há retry automático.
4. `POST /api/chat/cancel` descarta a prévia.
5. Como `addTransactions()` não devolve o ID criado, a confirmação lista as transações da conta naquela data antes e depois da gravação, dentro da mesma operação exclusiva e sem sincronizar entre as duas leituras. A transação nova é a diferença. Esse ID permite **desfazer** (`POST /api/chat/undo`), que só apaga a transação se ela continuar na mesma conta, data e valor.

## Modo IA

Opcional e por usuário (detalhes em [AI.md](AI.md)). O parser sempre roda primeiro; a IA só interpreta (uma chamada à Responses API com Structured Outputs) e devolve um plano que o backend valida. Perguntas usam os mesmos serviços de leitura (saldo, simulação, busca); lançamentos usam a mesma validação, prévia, confirmação e gravação do parser. Lotes são confirmados uma vez, revalidados antes da primeira gravação e gravados em ordem, parando na primeira falha.

## Frontend (`public/`)

HTML, CSS e JavaScript (módulos ES nativos), sem framework e sem build.

| Arquivo | Responsabilidade |
| --- | --- |
| `index.html` | Telas: carregando, login/cadastro, configuração do Actual, workspace (contas, conversa e configurações). |
| `theme.js` | Script clássico carregado antes do CSS: aplica o tema (sistema, claro ou escuro) antes da primeira pintura. |
| `app.css` | Identidade visual (roxo), com as cores em variáveis: tema escuro original e tema claro equivalente; layout em duas colunas e regras responsivas. |
| `app.js` | Controlador: telas, lista de contas, troca de conversas, envio, confirmação, menu, navegação mobile. |
| `js/api.js` | Cliente JSON com renovação automática da sessão. |
| `js/chat-view.js` | Renderização das mensagens e dos cards (prévia e disponibilidade). |
| `js/history.js` | Histórico visual em `localStorage` (10 mensagens por conversa, por usuário e ID da conta). |
| `js/navigation.js` | Regras puras de navegação (conta inicial, seleção, painel visível). |
| `js/setup.js`, `js/settings.js`, `js/tabs.js` | Formulário de conexão e painel de configurações em abas (Geral, Aparência, Segurança e autenticação, Actual Budget, IA, App para computador). |
| `js/appearance.js` | Aba Aparência: escolha do tema. |
| `js/security-settings.js`, `js/webauthn.js` | Aba Segurança: troca de senha, app autenticador (QR, códigos de recuperação), passkeys e a confirmação com segundo fator; chamadas WebAuthn do navegador. |
| `js/handoff.js` | Entrar pelo navegador: botão e espera no app para computador, tela de autorização no navegador. |
| `js/ai-settings.js`, `js/ai-format.js` | Seção de IA das configurações (switch, chave, modelo, teste) e formatação do consumo. |
| `quick.html`, `quick.css`, `js/quick.js`, `js/quick-keys.js` | Registro rápido (`/quick`): a janela do atalho global do app para computador; uma mensagem por vez, mesmos cards e histórico. |
| `js/desktop-bridge.js`, `js/desktop-card.js`, `js/desktop-settings.js` | Ponte com o app para computador (quando o site roda dentro dele), o card de download dos instaladores e as configurações do app (atalho, sons, início automático). |
| `js/entry-data.js` | Dados de exibição das respostas da API, comuns ao chat e ao registro rápido. |
| `manifest.webmanifest`, `icons/` | Manifesto do app instalável e ícones (192/512, maskable, apple-touch-icon). |
| `sw.js` | Service worker: rede primeiro e cache só dos arquivos da interface; ignora `/api/*` e `/health`. |

## App para computador (`desktop/`)

App Tauri 2 que abre este mesmo site, com bandeja, atalho global para o registro rápido e ditado por voz (o áudio é transcrito pelo servidor com a OpenAI). Detalhes em [DESKTOP.md](DESKTOP.md).

## Testes (`test/`)

Testes nativos do Node (`node:test`). `test/support/fake-actual.js` simula a API do Actual, inclusive o comportamento singleton, e `test/app.test.js` exercita a API HTTP completa com SQLite em memória. Nenhum teste acessa um servidor Actual real.
