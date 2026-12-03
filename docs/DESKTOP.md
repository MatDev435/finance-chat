# App para computador (Tauri 2)

O app para computador (`desktop/`) é uma casca leve em volta do mesmo site do Finance Chat. Ele acrescenta três coisas que um PWA não consegue: ficar na bandeja do sistema, um **atalho global** para o registro rápido e **ditado por voz** (segurar o atalho e falar). Sessões, prévias, confirmações, desfazer e histórico continuam exatamente como no navegador. Como compilar e distribuir: [desktop/README.md](../desktop/README.md).

## Por que Tauri

- Usa o navegador embutido do sistema (WebView2 no Windows, WKWebView no macOS, WebKitGTK no Linux): instaladores de poucos MB e pouco uso de memória, ao contrário do Electron, que leva um Chromium inteiro.
- Bandeja, atalho global, instância única e início com o sistema são plugins oficiais.
- O lado nativo é Rust, onde a captura do microfone roda bem.

A Web Speech API **não** é usada no app: nas webviews embutidas (e no Electron) ela não existe ou não funciona. O site continua usando a Web Speech API nos navegadores.

## Janelas

| Janela | Conteúdo |
| --- | --- |
| Principal | O site do Finance Chat. Fechar esconde na bandeja; sair pelo menu da bandeja. |
| Registro rápido | A página `/quick` do site, numa janela sem moldura, sempre por cima e sem ícone na barra de tarefas. A altura acompanha o conteúdo. Esconde com Esc, ao perder o foco ou depois de um registro bem-sucedido. |

As janelas principal e rápida começam numa página embutida que confere o servidor (`GET /health`, feito pelo Rust) e então abre o site. Na primeira execução, ela pede o endereço. Servidor fora do ar: mensagem acessível com **Tentar de novo**.

## Configurações do app

Desde a versão 0.3.0 não há mais janela própria: as configurações ficam no site, em **Configurações → App para computador → Este app** (versão, atalho, sons, início com o sistema), visíveis só dentro do app. **Configurações do app…** no menu da bandeja mostra a janela principal já nessa aba (depois do login, se a sessão tiver expirado).

**Trocar o endereço** leva a janela principal de volta à página de conexão embutida (com **Cancelar**). Só essa página salva um endereço novo, e o app reinicia em seguida: o site nunca pode apontar o app (e o microfone) para outro servidor.

O app 0.3.0 precisa do servidor 0.8.0 ou mais novo (com a aba nova). Um app antigo num servidor novo mostra um aviso na aba, apontando para a janela de configurações da bandeja.

## Entrar pelo navegador (passkeys)

A janela do app usa a webview do sistema, onde passkeys não funcionam de forma confiável. Por isso a tela de login do app oferece **Entrar pelo navegador**:

1. O app pede ao servidor um pedido de entrada e abre `/?handoff=<id>` no navegador padrão (comando `open_browser_login`, que monta o endereço a partir do servidor configurado; o site só passa o id).
2. No navegador, a pessoa entra como preferir (passkey, gerenciador de senhas, app autenticador), confere o código `XXXX-XXXX` que aparece nos dois lados e clica em **Autorizar**.
3. O app, que consulta o servidor a cada 2 segundos, recebe a própria sessão e entra. O pedido vale 5 minutos e uma vez; **Recusar** avisa o app.

Um app antigo (sem o comando) mostra o endereço para copiar e abrir no navegador.

## Atalho global: tocar ou segurar

```text
Alt+Espaço pressionado ─┬─ solto em menos de 280 ms → toque
                        │      janela rápida escondida → mostra para digitar
                        │      janela rápida em foco   → esconde
                        └─ ainda pressionado aos 280 ms → segurar
                               mostra a janela no modo voz, liga o microfone, som de início
                               solto → som de fim, transcreve, o texto entra no campo
```

- A decisão fica numa máquina de estados pura (`src-tauri/src/shortcut.rs`), testada sem timers. Ela absorve a repetição automática do teclado: em X11, segurar uma tecla gera pares solta/pressiona, então uma soltura só vale depois de 60 ms sem nova pressão.
- O atalho é configurável (Alt+Espaço, Ctrl+Shift+Espaço, Ctrl+Alt+Espaço, Win+Shift+Espaço). Se outro programa já usa o escolhido (por exemplo, o PowerToys Run usa Alt+Espaço), as configurações e o menu da bandeja avisam.
- O menu da bandeja pausa o atalho. `finance-chat-desktop --quick` abre o registro rápido (instância única), o que serve de alternativa no Wayland, onde atalhos globais não funcionam.

## Fluxo do registro rápido

1. A janela aparece com o foco no campo, na conta padrão (ou na última usada nela). Tab leva ao seletor de conta.
2. Digite ou dite. A transcrição **só preenche o campo** e é lida de volta para o leitor de tela; nada é enviado sozinho.
3. **Enter** envia para `POST /api/chat/preview`. A resposta aparece com os mesmos cards do chat: prévia, lote, esclarecimento, busca com gráfico, resumo.
4. **Ctrl+Enter** (⌘+Enter no macOS) aprova a prévia. Ele é ignorado nos primeiros 600 ms depois de a prévia aparecer, para que um segundo Enter por reflexo nunca aprove algo não lido. **Ctrl+1/2/3** escolhem uma categoria sugerida. Os botões também funcionam.
5. Depois de um registro limpo, a janela avisa e se esconde em 2,5 s; o desfazer continua por 10 minutos (botão ou "desfazer"). Registros com aviso (lote parcial, sincronização pendente) mantêm a janela aberta.
6. **Esc** só esconde: nunca cancela nem aprova. Uma prévia pendente continua lá ao reabrir (até expirar no servidor).
7. Tudo vai para o mesmo histórico da conta. A janela principal se atualiza quando o histórico muda ou quando ganha o foco, e "Abrir na conversa" leva à conta certa.

## Voz

- **Captura:** microfone padrão (cpal), numa thread dedicada, até soltar o atalho ou clicar de novo no microfone. O limite é de 60 s.
- **Sons:** tons gerados na hora, sem arquivos: dois tons subindo quando o microfone **começa a ouvir** (é a hora de falar), descendo quando para, um tom grave em erros. Os sons podem ser desligados.
- **Áudio enviado:** 16 kHz, mono, WAV de 16 bits, com o silêncio antes e depois da fala cortado (cerca de 32 KB por segundo). Microfones baixos recebem ganho automático; se o corte de silêncio falhar, o áudio vai inteiro, e quem decide se há fala é a transcrição. Só não são enviadas gravações curtas demais ou sem nenhum sinal (zeros), caso em que a janela explica que não chegou som do microfone: no Windows, é o que acontece quando a privacidade bloqueia o microfone para apps da área de trabalho. Do começo, só é descartado o trecho do som de início (160 ms).
- **Transcrição:** pelo servidor do Finance Chat, com a OpenAI (`gpt-transcribe`, idioma português) e a **chave do modo IA** do usuário. É preciso ativar a IA nas configurações do site. A janela rápida envia o áudio para `POST /api/voice/transcribe`; o servidor repassa à OpenAI, devolve o texto e **não guarda o áudio**.
- **Custo:** a OpenAI cobra o `gpt-transcribe` por minuto (US$ 0,0045 por minuto na página oficial de preços, em 22/11/2026), cerca de US$ 0,0004 por frase de 5 s. Cada transcrição é registrada no consumo da IA, com a duração e o custo estimado, e aparece numa linha própria ("Transcrição de voz") nas configurações do site.
- **Por que não local:** a primeira versão transcrevia no computador com o whisper.cpp, mas, nos testes reais, a espera ficou longa demais para o uso no dia a dia, e o modelo ocupava centenas de MB de memória. O `gpt-4o-mini-transcribe` (mais barato) foi descartado porque a OpenAI o descontinuou: ele deixa de funcionar em 26/02/2027.
- O parser aceita a pontuação típica de textos ditados.

## Acessibilidade

Requisito do projeto em todas as janelas:

- As janelas têm títulos descritivos ("Registro rápido — Finance Chat"), que o leitor de tela anuncia ao aparecerem. O foco vai direto para o campo.
- O campo do registro rápido tem rótulo, e os atalhos ficam ligados a ele por `aria-describedby`.
- Cada mudança de estado tem uma linha de status visível e um anúncio numa região ao vivo: ouvindo, transcrevendo, texto transcrito (lido por inteiro), erros, modelo ausente, registrado.
- A voz tem duas sinalizações independentes: som e anúncio. Quem não ouve o som recebe o texto, e quem não vê a tela recebe o som e a fala.
- Páginas embutidas:
  - campos com `label` e grupos com `fieldset`/`legend`;
  - erros em `role="alert"` ou `role="status"`;
  - progresso do download com texto, anunciado a cada 25%;
  - foco visível, suporte a `prefers-reduced-motion` e `forced-colors`.
- A bandeja usa menus nativos do sistema, lidos pelos leitores de tela.
- A janela rápida se esconde sozinha só depois de anunciar o registro (2,5 s). O resultado continua no histórico da janela principal.

## Segurança

- O app abre o site configurado; o resto continua com o servidor (cookies `HttpOnly`, CSRF, CSP).
- O site só pode chamar o conjunto de comandos `site` (`src-tauri/permissions/default.toml`):
  - mostrar, esconder e redimensionar a janela rápida;
  - abrir a janela principal (ou as configurações do app nela);
  - ligar e desligar a captura de voz;
  - abrir a própria página de entrada no navegador do sistema (`open_browser_login`: só o id do pedido, o endereço é o do servidor configurado);
  - ler um resumo (versão, atalho, se a voz está pronta) e as configurações do app;
  - salvar atalho, sons e início com o sistema (`save_preferences`);
  - voltar à página de conexão embutida (`change_server`).
- A permissão é concedida **em tempo de execução, só para a origem configurada**, e só nas janelas principal e rápida.
- O site **não** pode trocar o endereço do servidor (só a página de conexão embutida chama `save_settings`), baixar arquivos nem ler o sistema de arquivos.
- A captura de voz sempre toca o som de início (se ligado) e mostra o estado na janela rápida.
- A CSP do servidor só acrescenta os endereços do IPC do Tauri (`ipc:` e `http://ipc.localhost`) ao `connect-src`.
- Configurações do app sem segredos (endereço, atalho, sons) em JSON na pasta de configuração. A sessão fica nos cookies da webview, como num navegador.

## Limitações conhecidas

- Wayland: sem atalho global (use `--quick` num atalho do sistema e o botão de microfone).
- Linux: a bandeja precisa da `libayatana-appindicator3` (dependência do pacote `.deb`). Sem ela, o app funciona sem bandeja, e fechar a janela principal encerra o app.
- Sem assinatura de código, o Windows e o macOS mostram avisos na instalação.
- Sem atualização automática: novas versões são baixadas pelas configurações do site.
- Passkeys não funcionam dentro da janela do app: use **Entrar pelo navegador**. Para cadastrar uma passkey, abra o site no navegador.
- A voz precisa de internet e do modo IA ativado com a chave da OpenAI (cada transcrição tem um custo pequeno, registrado nas configurações do site).
