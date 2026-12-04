# API HTTP

Implementada em `src/app.js`. Todas as respostas são JSON com `ok: true|false`. Erros trazem `code` (estável, para o frontend) e `error` (mensagem em português). Alguns trazem também `field` (campo inválido) ou `reason` (causa de falha do Actual).

## Regras gerais

- Rotas `/api/*` exigem sessão, exceto as de `/api/auth/*`.
- Requisições que alteram estado (`POST`, `PUT`) precisam de `Content-Type: application/json` e são recusadas (`403`) se vierem de outro site (`Origin` ou `Sec-Fetch-Site`).
- O corpo é limitado a 16 KB.
- A sessão usa dois cookies `HttpOnly`, com `SameSite=Strict`: `fc_access` (15 minutos, `Path=/`) e `fc_refresh` (`Path=/api/auth`).
- Um `401` com `AUTH_REQUIRED` indica access token expirado ou ausente: chame `POST /api/auth/refresh` e repita a requisição.

## Saúde

### `GET /health`

`200 { ok: true }`. Verifica apenas o processo HTTP.

## Autenticação

| Rota | Corpo | Respostas |
| --- | --- | --- |
| `GET /api/auth/options` | (nenhum) | `200 { signupOpen, firstUser, passkeys }` (`passkeys`: o endereço usado aceita passkeys) |
| `POST /api/auth/register` | `{ username, password }` | `201 { user }` com cookies · `400 INVALID_INPUT` · `403 SIGNUP_DISABLED` · `409 USERNAME_TAKEN` · `429` |
| `POST /api/auth/login` | `{ username, password }` | `200 { user }` com cookies · com o app autenticador ativo, `200 { mfaRequired: true, methods: { totp, recoveryCode, passkey } }` e o cookie `fc_mfa` (5 min) no lugar da sessão · `401 INVALID_CREDENTIALS` · `429 TOO_MANY_ATTEMPTS` (com `Retry-After`) |
| `POST /api/auth/mfa` | `{ code }`, `{ recoveryCode }` ou `{ passkey: { challengeId, response } }` | `200 { user }` com cookies (e `recoveryCodesLeft` quando um código de recuperação foi usado) · `401 INVALID_CODE`/`PASSKEY_INVALID` (com `field`) · `401 MFA_EXPIRED` (volte à senha) · `429` (5 tentativas por usuário a cada 15 min) |
| `POST /api/auth/mfa/passkey-options` | `{}` | `200 { challengeId, options }` para `navigator.credentials.get()`, só com as passkeys do usuário · `401 MFA_EXPIRED` |
| `POST /api/auth/passkey/options` | `{}` | `200 { challengeId, options }` (qualquer passkey deste domínio pode responder) · `409 PASSKEY_UNAVAILABLE` |
| `POST /api/auth/passkey` | `{ challengeId, response }` | `200 { user }` com cookies · `401 PASSKEY_INVALID`/`PASSKEY_EXPIRED` |
| `POST /api/auth/handoff/start` | `{}` | `200 { id, pollToken, code, expiresAt }`: pedido de entrada do app para computador pelo navegador (5 min) |
| `POST /api/auth/handoff/poll` | `{ pollToken }` | `200 { status: "pending" \| "denied" \| "expired" }` · `200 { status: "approved", user }` com cookies (uma vez) |
| `POST /api/auth/refresh` | `{}` | `200` com cookies novos · `401 SESSION_EXPIRED` (cookies apagados) |
| `POST /api/auth/logout` | `{}` | `200` (sessão revogada, cookies apagados) |

## Segurança da conta

Rotas com sessão. As que mudam algo sensível pedem **confirmação de identidade** no corpo: a senha (`password`, ou `currentPassword` na troca de senha) e, quando o usuário tem segundo fator neste endereço, um deles: `code` (app autenticador), `recoveryCode` ou `passkey: { challengeId, response }` (de `POST /api/security/passkey-challenge`). Falhas respondem `403` (nunca `401`, que o cliente trata como sessão expirada) com `field`: `INVALID_PASSWORD`, `INVALID_CODE`, `PASSKEY_REQUIRED`, `PASSKEY_INVALID`, `PASSKEY_EXPIRED`. Limite: 10 falhas por usuário a cada 15 minutos.

| Rota | Corpo | Respostas |
| --- | --- | --- |
| `GET /api/security` | (nenhum) | `200 { totp: { enabled, since }, recoveryCodesLeft, passkeys: { available, reason, domain, items: [{ id, name, domain, createdAt, lastUsedAt, synced, here }] }, factors: { totp, recoveryCode, passkey } }` (`reason`: `ip`, `insecure` ou `host` quando passkeys não funcionam neste endereço) |
| `POST /api/security/password` | confirmação + `{ newPassword }` | `200 { message, revokedSessions }`: as outras sessões são encerradas |
| `POST /api/security/totp/setup` | confirmação | `200 { secret, uri, qr }` (chave em grupos de 4, `otpauth://`, QR em SVG `data:`) · `409 TOTP_ALREADY_ENABLED` |
| `POST /api/security/totp/confirm` | `{ code }` | `200 { recoveryCodes, security }` (10 códigos, mostrados só agora) · `400 INVALID_CODE` · `409 NO_TOTP_SETUP` (30 min para confirmar) |
| `POST /api/security/totp/disable` | confirmação | `200 { security }` (os códigos de recuperação também são apagados) |
| `POST /api/security/recovery-codes` | confirmação | `200 { recoveryCodes, security }` (os anteriores deixam de valer) |
| `POST /api/security/passkey-challenge` | `{}` | `200 { challengeId, options }` para confirmar com passkey · `409 NO_PASSKEY` |
| `POST /api/security/passkeys/options` | confirmação | `200 { challengeId, options }` para `navigator.credentials.create()` · `409 PASSKEY_UNAVAILABLE`/`TOO_MANY_PASSKEYS` (20) |
| `POST /api/security/passkeys` | `{ challengeId, response, name? }` | `201 { passkey, security }` · `400 PASSKEY_INVALID`/`PASSKEY_EXPIRED` · `409 PASSKEY_EXISTS` |
| `POST /api/security/passkeys/remove` | confirmação + `{ id }` | `200 { security }` · `404 PASSKEY_NOT_FOUND` |
| `POST /api/handoff/view` | `{ id }` | `200 { code, createdAt, expiresAt, sameNetwork }`: o pedido do app para computador a autorizar · `404 HANDOFF_NOT_FOUND` |
| `POST /api/handoff/approve` · `POST /api/handoff/deny` | `{ id }` | `200` · `404 HANDOFF_NOT_FOUND` (aprovar) |

## Usuário e conexão

### `GET /api/me`

```json
{
  "ok": true,
  "user": { "id": 1, "username": "ana" },
  "connection": { "configured": true, "serverUrl": "https://actual.exemplo.com", "syncId": "…", "authMethod": "password", "hasEncryptionPassword": false },
  "settings": { "defaultAccountId": "uuid-da-conta", "theme": "system" },
  "ai": { "enabled": false, "model": "gpt-6-luna", "hasKey": false, "keyUpdatedAt": null }
}
```

Nunca devolve senhas, chaves ou tokens.

### `POST /api/connection/test` e `PUT /api/connection`

Corpo:

```json
{ "serverUrl": "https://actual.exemplo.com", "syncId": "…", "authMethod": "password", "serverSecret": "…", "useEncryption": false, "encryptionPassword": "" }
```

- `authMethod`: `password` (senha do servidor) ou `token` (chave de API, passada como `sessionToken` à API).
- Ao editar, `serverSecret` vazio mantém a senha salva, **desde que o servidor não mude**. O mesmo vale para `encryptionPassword` quando servidor e Sync ID não mudam.
- `test` abre o orçamento e devolve `{ accounts, message }` sem salvar. `PUT` testa e só salva se o teste passar.
- Erros: `400 INVALID_INPUT` (com `field`), `503 ACTUAL_ERROR` (com `reason`: `authentication`, `token`, `budget-not-found`, `encryption-required`, `encryption`, `network`, `version`, `clock-drift`, `actual`).

## Contas e preferências

### `GET /api/accounts`

Sincroniza e devolve as contas abertas e dentro do orçamento: `{ accounts: [{ id, name }] }`. Erros: `409 CONNECTION_REQUIRED`, `409 CONNECTION_UNREADABLE` (a `APP_SECRET` mudou), `503 ACTUAL_ERROR`.

### `PUT /api/settings`

`{ defaultAccountId?: "uuid" | null, theme?: "system" | "light" | "dark" }` (ao menos um dos dois). A conta precisa estar na lista atual do usuário (`409 ACCOUNT_UNAVAILABLE` se não estiver). O tema também vem em `GET /api/me` (`settings.theme`).

## Modo IA

### `GET /api/ai`

`{ settings, models: [{ id, name, description, prices: { input, cachedInput, output } }], defaultModel, pricing: { version, source }, usage }`. Preços em US$ por 1M tokens. `usage` traz `month`, `total`, `currentMonth` e `transcription: { total, currentMonth }` (transcrições de voz: `requests`, `audioMs`, `costNanoUsd`, já incluídas nos totais), cada um com `requests`, `requestsWithoutUsage`, `requestsWithoutCost`, `inputTokens`, `cachedInputTokens`, `outputTokens`, `reasoningTokens`, `totalTokens` e `costNanoUsd` (1e-9 US$). Só do usuário da sessão.

### `PUT /api/ai/settings`

`{ enabled?: boolean, model?: string, apiKey?: string, removeKey?: true }`. Só muda o que for enviado; `apiKey` vazio mantém a chave salva. Devolve `{ settings }` (sem a chave). Erros: `400 INVALID_INPUT` com `field` (`enabled`, `model`, `apiKey`).

### `POST /api/ai/test`

`{ model?, apiKey? }` (sem `apiKey`, usa a chave salva). Não salva nada. Confere se a chave lista o modelo (`GET /v1/models`) e faz uma chamada com o schema real (registrada no consumo como teste). `200 { message, availableModels, usage }`. Erros: `400 INVALID_INPUT`, `502 AI_AUTH | AI_FORBIDDEN | AI_QUOTA | AI_MODEL_UNAVAILABLE | AI_BAD_REQUEST`, `429 AI_RATE_LIMIT` (com `Retry-After`) ou `TOO_MANY_ATTEMPTS` (10 testes a cada 5 minutos), `503 AI_UNAVAILABLE | AI_NETWORK`, `504 AI_TIMEOUT`, `409 AI_KEY_UNREADABLE`.

## Chat

### `POST /api/chat/preview`

`{ accountId, message, categoryId? }` (mensagem com até 500 caracteres). Não grava nada.

`categoryId` é opcional: é enviado quando o usuário escolhe uma das sugestões de categoria. Ele substitui a categoria escrita na mensagem, depois de validado contra o orçamento. Categoria desconhecida devolve `400` (`VALIDATION_ERROR` para transações, `CATEGORY_NOT_FOUND` para perguntas de saldo) com `suggestions: [{ id, name }]` (até 3).

- Transação: `{ kind: "transaction", pendingId, expiresAt, preview: { command, account, category, transaction, text } }`. Em compras divididas, `category` é `null`, `preview.splits` traz `[{ amount, category: { id, name } }]` e `transaction.subtransactions` traz as partes. `categoryId` não pode ser usado com divisões (`400`).
- `Quanto tenho em X?`: `{ kind: "category-available", message, category, month, available }`.
- `Posso gastar R$ N com X?`: `{ kind: "category-can-spend", message, category, month, available, requested, remaining, canSpend }`.
- Meta de longo prazo (`como está minha meta de X?`, `quanto preciso guardar por mês para bater a meta de X em N meses?`): `{ kind: "category-goal", message, category, month, goal: { target, saved, remaining, percent, reached, months, monthly } }` (centavos; `percent` com uma casa decimal; `months` e `monthly` são `null` sem prazo). Uma categoria sem meta de longo prazo responde `{ kind: "text", message }`.
- Resumo do mês (`como estou esse mês?`, `resumo do mês passado`; outros meses pelo modo IA): `{ kind: "summary", message, summary: { month, from, to, account, expenses, expenseCount, incomes, incomeCount, net, topExpenses: [{ date, amount, payee, category, notes }], budget: { budgeted, spent, topCategories: [{ name, spent }], overspent: [{ name, balance }], overspentCount } | null } }` (centavos; `budget` é do orçamento inteiro, `null` se o orçamento não tem aquele mês).

Com o modo IA ativado, a mensagem que o parser não entende (ou entende só em parte) é interpretada pela IA, e a resposta pode ser também:

- Lote: `{ kind: "batch", pendingId, expiresAt, account, items: [preview], text }`. Confirmado de uma vez com `POST /api/chat/confirm`.
- Esclarecimento: `{ kind: "clarify", draftId, expiresAt, message, items, missing: [{ item, part, field, label, typed, suggestions }], categories: [{ id, name }] }`. Nada a confirmar ainda; responda no chat ou use `POST /api/chat/draft`.
- Busca: `{ kind: "search", message, search: { result, type, from, to, account, payees, notes, payeeAsNotes, category, minAmount, maxAmount, count, total, transactions: [{ date, amount, payee, category, notes }] } }` (centavos). `notes` é o texto procurado nas notas; `payeeAsNotes: true` quando nenhum beneficiário tinha o nome pedido e o termo foi procurado nas notas. Com `result: "by_month"`, vêm também `months: [{ month: "YYYY-MM", count, total }]` (todos os meses do período, inclusive vazios) e `truncated` (período cortado nos últimos 24 meses). Uma soma (`result: "sum"`) cujo período cobre de 2 a 24 meses também traz `months`, usado no gráfico de barras. Perguntas como `quanto gastei com alimentação em outubro?` ou `... nos últimos 3 meses por mês?` são respondidas como busca também sem o modo IA (`source: "parser"`).
- Várias respostas: `{ kind: "answers", answers: [...] }`.
- Texto: `{ kind: "text", message }` (perguntas de esclarecimento, pedidos fora do escopo, rascunho descartado).

Toda resposta traz `source`: `parser`, `ai` ou `local` (rascunho completado sem IA), e pode trazer `notes: [texto]` (por exemplo, "não registrei nenhuma movimentação" numa mensagem mista). Erros do modo IA: `422 AI_INVALID_PLAN | AI_REFUSAL | AI_INCOMPLETE`, `502 AI_*`, `429 AI_TOO_MANY` (40 chamadas a cada 10 minutos) ou `AI_RATE_LIMIT`, `409 AI_DISABLED | AI_KEY_UNREADABLE`.

Valores em centavos, exceto `command.amount`. Erros: `400 INVALID_COMMAND | VALIDATION_ERROR | CATEGORY_NOT_FOUND | INVALID_INPUT`, `409 ACCOUNT_UNAVAILABLE | CONNECTION_REQUIRED`, `503 ACTUAL_ERROR`.

### `POST /api/chat/confirm`

`{ pendingId }`. Grava uma vez, na conta da prévia.

- `200 { synced: true, account, message }`: gravada e sincronizada.
- `200 { synced: false, account, message }`: gravada na cópia local; será enviada ao servidor na próxima sincronização. **Não reenvie.**
- `409 NO_PENDING_TRANSACTION | PENDING_EXPIRED | CONNECTION_CHANGED | ACCOUNT_UNAVAILABLE`: nada foi gravado.
- `503 ACTUAL_ERROR`: falha antes da gravação, nada foi gravado.
- `503 WRITE_UNCERTAIN`: a própria gravação falhou. Verifique no Actual antes de tentar de novo.

A confirmação também devolve `undoId`, `undoExpiresAt` e `undoTtlMs` quando a transação criada pôde ser identificada.

Para um lote (`kind: "batch"` na prévia), conta e categorias de todos os itens são revalidadas antes da primeira gravação (qualquer problema: nada gravado). Depois os itens são gravados em ordem, parando na primeira falha:

- `200 { kind: "batch", complete, synced, account, results: ["written" | "uncertain" | "skipped"], message }`. Com `complete: false`, `message` lista o que foi registrado, o que ficou incerto (verifique no Actual) e o que não foi enviado.
- Um lote completo cujos IDs foram identificados devolve também `undoId`, `undoExpiresAt` e `undoTtlMs`: o desfazer apaga o lote inteiro. Um lote interrompido não tem `undoId` e encerra o desfazer da conversa.

### `POST /api/chat/undo`

`{ accountId, undoId? }`: desfaz a última confirmação desta conversa (uma transação ou um lote inteiro). Sem `undoId`, usa a mais recente; a mensagem `desfazer` em `/api/chat/preview` faz o mesmo e responde com `kind: "undo"`.

- `200 { kind: "undo", undoneId, synced, message }`: transação apagada (com `synced: false`, apagada na cópia local e enviada na próxima sincronização).
- `409 NO_UNDO | UNDO_EXPIRED`: não há o que desfazer (outra conversa, outro usuário, já desfeita ou prazo de 10 minutos esgotado).
- `409 UNDO_NOT_FOUND | UNDO_CHANGED`: a transação (ou uma das transações do lote) foi apagada ou alterada no Actual; nada foi feito.
- `409 CONNECTION_CHANGED`: a conexão mudou depois do registro.
- `503 ACTUAL_ERROR`: Actual indisponível; nada foi feito e o desfazer continua disponível.
- `503 UNDO_UNCERTAIN`: a exclusão falhou no meio (num lote, a mensagem diz quantas já foram apagadas). Verifique no Actual.

### `POST /api/chat/cancel`

`{ pendingId }`: `200 { message: "Movimentação cancelada." }`. Idempotente.

`{ accountId, draftId }`: descarta o rascunho de um esclarecimento da IA. Idempotente.

### `POST /api/chat/draft`

`{ accountId, draftId, item, part, categoryId }`: escolhe, na tela, a categoria de um campo pendente de um esclarecimento (`item` e `part` numerados a partir de 1; `part: null` fora de divisões). Não chama a IA. Responde como `/api/chat/preview` (outro `clarify`, uma prévia ou um lote). `409 NO_DRAFT` se o rascunho expirou, foi substituído ou é de outro usuário ou conversa.

## App para computador

### `GET /api/desktop`

Instaladores disponíveis em `DESKTOP_DIR`: `{ version, installers: [{ name, platform: "windows" | "macos" | "linux", format: "exe" | "msi" | "dmg" | "appimage" | "deb" | "rpm", label, arch, version, size, sha256, url }] }`. Lista vazia quando a pasta não existe.

### `POST /api/voice/transcribe`

Corpo: um WAV PCM de 16 bits (`Content-Type: audio/wav`, até 4 MB e 90 s), gravado pelo app para computador. O servidor envia o áudio à OpenAI (`gpt-transcribe`, idioma `pt`) com a chave da IA do usuário e devolve `200 { text, durationMs, costNanoUsd }`. O áudio não é guardado; o consumo é registrado como transcrição, com o custo estimado pela duração (US$ 0,0045 por minuto). Erros: `409 AI_DISABLED` (IA desativada ou sem chave), `400 INVALID_AUDIO`, `413 PAYLOAD_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, `429 TOO_MANY_ATTEMPTS` (60 a cada 10 minutos) e os erros `AI_*` da OpenAI.

### `GET /downloads/<nome>`

Entrega um instalador (`application/octet-stream`, `Content-Disposition: attachment`) a usuários com sessão (`401` sem sessão). Só arquivos comuns da pasta com nome e extensão de instalador; qualquer outro caminho devolve `404`.

## Arquivos estáticos

`GET /` serve `public/index.html` e `GET /quick` serve `public/quick.html` (o registro rápido do app para computador). Arquivos `.html`, `.css`, `.js` e `.svg` dentro de `public/` são servidos com `Cache-Control: no-cache`. Qualquer outro caminho devolve `404`.

## Mudanças em relação à versão 0.1

- `/preview`, `/confirm` e `/cancel` viraram `/api/chat/*` e exigem `accountId` e `pendingId`.
- `/parse`, `/validate` e `/api/categories` foram removidas: não eram usadas pelo frontend e não tinham autenticação.
- `CORS_ORIGIN` foi removida: frontend e API ficam sempre na mesma origem.
