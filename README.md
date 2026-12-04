# Finance Chat

Aplicação self-hosted para registrar movimentações no [Actual Budget](https://actualbudget.org) escrevendo em português, como numa conversa:

```text
Gastei 40 reais no mercado categoria alimentação
Ganhei 250,50 de freelance categoria salário
Gastei 10 reais e 94 centavos no Uber, categoria transporte, notas indo para o trabalho
Quanto ainda tenho em Alimentação?
Posso gastar R$ 50 com Alimentação?
Como estou esse mês?
Quanto gastei com alimentação nos últimos 3 meses por mês?
```

A interpretação é feita por um **parser determinístico** (regras fixas, sem serviços externos). Opcionalmente, cada usuário pode ativar um **modo IA** com a própria chave da OpenAI, para mensagens livres, vários lançamentos de uma vez e buscas no histórico: o parser continua sendo a primeira tentativa, e toda gravação continua exigindo confirmação. A aplicação é um único processo Node.js leve, com poucas dependências e SQLite embutido. Docker não é necessário.

## Funcionalidades

- **Cadastro e login** com nome de usuário e senha. A sessão persiste entre visitas e é renovada automaticamente.
- **Verificação em duas etapas** com app autenticador (Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden, Authy...), com QR code e 10 códigos de recuperação, e **passkeys** (digital, rosto ou PIN do aparelho) para entrar sem senha. Passkeys exigem o site aberto pelo domínio com HTTPS. Tudo em **Configurações → Segurança e autenticação**, onde também se troca a senha.
- **Tema claro, escuro ou o do sistema** (padrão), em **Configurações → Aparência**, salvo na conta.
- **Vários usuários**, cada um com a **própria conexão** com o Actual Budget (servidor, arquivo e credenciais próprios). Um usuário nunca vê nem altera os dados de outro.
- **Uma conversa por conta**, com organização parecida com a do WhatsApp Web: lista de contas à esquerda e a conversa da conta selecionada à direita. No celular, as duas telas se alternam.
- **Contas identificadas pelo ID estável do Actual.** Renomear uma conta no Actual não quebra nada, e o novo nome aparece na próxima atualização da lista.
- **Confirmação explícita:** toda movimentação passa por uma prévia, e só é gravada quando você clica em **Aprovar**.
- **Conta padrão:** a conversa aberta automaticamente ao entrar.
- **Histórico visual** das últimas 10 mensagens de cada conversa, guardado só no navegador (`localStorage`).
- **Configuração guiada** da conexão com o Actual, com tutorial e teste de conexão.
- **Datas no texto** (`ontem`, `dia 12`, `12/11`), **compras divididas** em várias categorias, **sugestão de categoria** para erros de digitação, **desfazer** o último lançamento e **resumo do mês** (despesas, receitas, maiores gastos e categorias estouradas) e **quanto gastei** numa categoria ou num beneficiário, num período ou mês a mês, com **gráfico de barras** acessível ao leitor de tela. Tudo por regras fixas, sem IA.
- **Metas de longo prazo** do Actual (o "long-term goal" ou o `#goal` nas notas): "como está minha meta de 1Password?" mostra um cartão com a meta, quanto já foi guardado, a porcentagem e quanto falta, com barra de progresso; "quanto preciso guardar por mês para bater a meta de viagem em 6 meses?" calcula o valor mensal. Só leitura, sem IA.
- **Ditado por voz** no campo de mensagem (Web Speech API), no computador e no celular, em navegadores com suporte (Chrome, Edge, Safari; no Firefox o botão não aparece). O texto ditado só preenche o campo: você revisa e envia, e toda movimentação continua passando pela prévia. O áudio é processado pelo serviço de voz do próprio navegador (Google no Chrome/Android, Apple no Safari/iOS), nunca pelo Finance Chat. Precisa de HTTPS (ou `localhost`).
- **App instalável (PWA)** no celular e no computador: ícone na tela inicial, abre em tela cheia, sem loja e sem rastreamento.
- **App para computador (Windows, macOS, Linux)**, opcional: fica na bandeja do sistema e abre o **registro rápido com Alt+Espaço**. Toque para digitar; segure enquanto fala para ditar, com sons marcando o início e o fim da gravação; o áudio é transcrito pela OpenAI com a chave do modo IA, e o custo aparece no consumo da IA. Os instaladores aparecem em **Configurações → App para computador**. Veja [docs/DESKTOP.md](docs/DESKTOP.md) e [desktop/README.md](desktop/README.md).
- **Modo IA opcional (OpenAI)**, desativado por padrão e configurado por usuário (chave própria, cifrada no servidor, e modelo GPT-6 à escolha, com GPT-6 Luna como padrão). Entende mensagens livres, vários lançamentos numa mensagem (que podem ser desfeitos juntos), compras divididas descritas livremente, saldos, simulações, resumos de qualquer mês e buscas como "quanto gastei no McDonald's nos últimos 3 meses?" ou "quanto gastei com Monster?" (pelas notas). A IA só interpreta: nunca grava sem confirmação, nunca escolhe a categoria e nunca apaga nada. O consumo de tokens e o custo estimado de cada usuário aparecem nas configurações. Veja [docs/AI.md](docs/AI.md).

## Requisitos

- Node.js 22 ou mais recente (testado no 24).
- Um servidor Actual Budget acessível pela máquina do Finance Chat.
- Linux, macOS ou WSL. Em produção, um Ubuntu Server com systemd e, de preferência, um reverse proxy com HTTPS (Caddy, por exemplo).

## Instalação local

```bash
npm ci
cp .env.example .env
# gere a chave da aplicação e cole em APP_SECRET no .env:
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
npm start
```

Abra `http://localhost:3000` pelo endereço do servidor. Não abra o `public/index.html` direto pelo sistema de arquivos. O primeiro acesso mostra **Criar conta**. Depois do cadastro, o Finance Chat pede os dados do Actual.

## Variáveis de ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `APP_SECRET` | (obrigatória) | Chave com pelo menos 32 caracteres aleatórios. Cifra as credenciais do Actual guardadas no SQLite e assina as sessões. **Faça uma cópia segura**: se ela se perder, as conexões salvas com o Actual precisam ser refeitas. |
| `HOST` | `127.0.0.1` | Interface de escuta. |
| `PORT` | `3000` | Porta HTTP. |
| `DATA_DIR` | `./data` | Diretório persistente com o banco `finance-chat.sqlite`, os caches do Actual (`actual/<id do usuário>/`) e os backups. Em produção, deixe fora da pasta do código (`/var/lib/finance-chat`). |
| `TRUST_PROXY` | `false` | Use `true` atrás de um reverse proxy, para que o limite de tentativas de login use o IP real do cliente. |
| `COOKIE_SECURE` | `auto` | `auto` marca os cookies como `Secure` quando a requisição chega por HTTPS (direto ou via `X-Forwarded-Proto`). Também aceita `true` e `false`. |
| `ALLOW_SIGNUP` | `false` | O primeiro usuário sempre pode se cadastrar. Os demais só com `true`. |
| `APP_TIME_ZONE` | `America/Sao_Paulo` | Fuso da data das movimentações e do mês das consultas. |
| `BACKUP_KEEP` | `14` | Quantos backups o `npm run backup` mantém. |
| `DESKTOP_DIR` | `DATA_DIR/desktop` | Pasta com os instaladores do app para computador oferecidos em **Configurações → App para computador** (veja [desktop/README.md](desktop/README.md)). |

As credenciais do Actual **não** ficam no `.env`. Cada usuário informa as suas na interface.

## SQLite

O banco fica em `DATA_DIR/finance-chat.sqlite` e é criado na primeira execução. As migrações rodam automaticamente na inicialização: são versionadas com `PRAGMA user_version`, idempotentes e transacionais. O banco guarda:

- usuários (hash `scrypt` das senhas);
- sessões (somente o hash dos refresh tokens);
- conexão de cada usuário com o Actual (senhas cifradas com AES-256-GCM);
- preferências (conta padrão e tema);
- segundo fator: chave do app autenticador (cifrada com AES-256-GCM), códigos de recuperação (só o HMAC) e passkeys (só a chave pública);
- configuração de IA de cada usuário (ativação, modelo e chave da OpenAI cifrada com AES-256-GCM);
- consumo da OpenAI por chamada (tokens e custo estimado, nunca o conteúdo das mensagens).

Mensagens do chat **não** são guardadas no servidor. O arquivo é criado com permissão `600` e o diretório com `700`.

## Autenticação

- Senhas com `scrypt` (parâmetros recomendados pela OWASP).
- Access token de 15 minutos e refresh token de até 30 dias sem uso (máximo de 90 dias), ambos em cookies `HttpOnly` com `SameSite=Strict`, e `Secure` em HTTPS. O refresh token é trocado a cada renovação, e o reuso de um token antigo encerra a sessão.
- Logout invalida a sessão imediatamente no servidor.
- Limite de tentativas de login por usuário e por IP.
- Proteção contra CSRF: cookies `SameSite=Strict`, JSON obrigatório e checagem de `Origin`/`Sec-Fetch-Site`.
- **App autenticador (TOTP):** ative em **Configurações → Segurança e autenticação**, leia o QR code e guarde os códigos de recuperação. A partir daí, o login com senha pede o código do app (ou um código de recuperação, ou uma passkey).
- **Passkeys:** funcionam com o Finance Chat aberto pelo **nome do domínio com HTTPS** (como no Caddy do [guia de deploy](docs/DEPLOYMENT.md)), sem configuração extra: o servidor usa o domínio de cada acesso. Atrás de proxy, mantenha o `Host` e o `X-Forwarded-Proto` (o Caddy já faz isso) e, se o proxy trocar o `Host`, use `TRUST_PROXY=true` com `X-Forwarded-Host`. Acessando por IP ou por HTTP, a opção aparece desativada com a explicação. Cada passkey só funciona no domínio em que foi criada.
- **Trocar a senha** pede a senha atual e o segundo fator ativo, e encerra as outras sessões.
- **Recuperação pelo administrador:** quem perdeu o celular e os códigos de recuperação, ou esqueceu a senha, recupera o acesso no servidor:

```bash
npm run admin -- users                     # usuários e as formas de entrar de cada um
npm run admin -- disable-2fa <usuário>     # desativa o app autenticador (e os códigos de recuperação)
npm run admin -- remove-passkeys <usuário> # apaga as passkeys do usuário
npm run admin -- reset-password <usuário>  # nova senha (digitada no terminal); encerra as sessões
```

Em produção, rode na pasta do código como o usuário do serviço, apontando para a pasta de dados (como no backup): `sudo -u finance-chat env DATA_DIR=/var/lib/finance-chat node scripts/admin.js users`.

## Conexão com o Actual Budget

Depois do primeiro login, a tela **Conectar ao Actual Budget** pede:

| Campo | Onde encontrar |
| --- | --- |
| Endereço do servidor | O endereço que você usa para abrir o Actual no navegador. |
| Sync ID | No Actual: *Configurações* → *Mostrar configurações avançadas* → *Sync ID*. |
| Senha do servidor **ou** chave de API | A senha de login do Actual, ou uma chave criada em *Configurações → Geral → Segurança → Chaves de API* (versões recentes). |
| Senha de criptografia (opcional) | Só se o orçamento usa criptografia de ponta a ponta. |

O botão **Testar conexão** abre o orçamento e conta as contas encontradas, sem gravar nada. A conexão só é salva depois de um teste bem-sucedido. Ela pode ser revisada depois em **Configurações → Revisar conexão**.

## Múltiplas contas

Cada conta **aberta** e **dentro do orçamento** do Actual vira uma conversa. Tudo o que é enviado numa conversa é registrado **somente** naquela conta, identificada pelo ID.

- A lista é atualizada ao entrar e pelo botão de atualizar (⟳), sem polling.
- Contas novas aparecem na próxima atualização. Contas renomeadas mantêm a conversa e o histórico.
- Contas fechadas, excluídas ou fora do orçamento (que não usam categorias) não aparecem. Se a conta sumir entre a prévia e a confirmação, nada é gravado e nenhuma outra conta é usada no lugar.
- Perguntas de saldo por categoria funcionam em qualquer conversa, porque valem para o orçamento inteiro.

## Conta padrão

Em **Configurações → Geral → Conta padrão**, escolha a conversa que abre automaticamente ao entrar. A preferência usa o ID da conta: sobrevive a renomeações, e se a conta deixar de existir o Finance Chat avisa e mostra a lista, em vez de abrir outra conta.

## Instalar como app

Com o Finance Chat servido por **HTTPS** (ou em `localhost`):

- **Android (Chrome):** menu ⋮ → *Instalar app* (ou *Adicionar à tela inicial*).
- **iPhone (Safari):** botão Compartilhar → *Adicionar à Tela de Início*.
- **Computador (Chrome/Edge):** ícone de instalar na barra de endereços.

O service worker guarda só os arquivos da interface, para abrir rápido e mostrar uma mensagem clara sem conexão. Respostas da API (contas, transações, sessão) nunca são guardadas. Não há notificações push, sincronização em segundo plano ou analytics.

## Comandos

```bash
npm start        # inicia o servidor
npm test         # testes (node:test, sem dependências extras)
npm run backup   # backup online do SQLite em DATA_DIR/backups
npm run admin    # recuperação de acesso (veja Autenticação)
```

Os testes usam SQLite em memória e um Actual simulado. Nenhum teste acessa um orçamento real. A busca também é verificada no motor real do `@actual-app/api`, offline, com um orçamento fictício criado numa pasta temporária. Nenhum teste chama a OpenAI: as respostas do modelo são simuladas, então `npm test` não precisa de chave, créditos nem internet.

## Deploy, atualização e backup

- [Deploy no Ubuntu Server com systemd](docs/DEPLOYMENT.md)
- [Guia de atualização da instalação existente no homelab](docs/UPGRADE-HOMELAB.md)

## Documentação técnica

- [Arquitetura](docs/ARCHITECTURE.md)
- [API HTTP](docs/API.md)
- [Parser](docs/PARSER.md)
- [Modo IA (OpenAI)](docs/AI.md)
- [App para computador (Tauri)](docs/DESKTOP.md)
- [Segurança](docs/SECURITY.md)
- [Decisões técnicas](docs/DECISIONS.md)
