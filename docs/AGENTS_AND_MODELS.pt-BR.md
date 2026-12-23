# Outros programas e outros modelos

[In English](AGENTS_AND_MODELS.md)

O Levitate oferece as ferramentas de navegador a qualquer programa que fale MCP. Antigravity e Claude Code são os dois com que ele foi feito. Esta página trata dos outros, e do uso de outros modelos por meio deles.

## Leia antes

- **O que a página mostra vai para a empresa do modelo que você escolher.** Texto, conteúdo de formulários e prints. Valem os termos dela, não os do Antigravity ou do Claude Code.
- **Um modelo mais fraco resiste menos a uma página maliciosa.** A página pode escrever ordens para o agente. O painel continua pedindo antes das ações sensíveis, nos modos que pedem, mas não torna o modelo cuidadoso.
- **Arquivos e terminal são do outro programa.** O Levitate só controla o navegador. O que o programa pode fazer com os seus arquivos ou comandos é definido nele, e nenhuma autorização no painel do Levitate cobre isso. O OpenCode, por padrão, permite a maioria das ações sem perguntar. Mude isso antes de deixar que ele leia páginas em que você não confia.
- **A sua chave de API fica no OpenCode ou no Codex.** É lá que você a configura. O Levitate nunca pede, recebe nem guarda essa chave.
- **Modelo sem visão trabalha por texto.** A leitura `page_state` lista os campos e botões, então a maioria das tarefas não precisa de print.

## OpenCode

1. Instale o [OpenCode](https://opencode.ai) e conecte o seu provedor nele.
2. Instale o Levitate como o [README](../README.pt-BR.md) ensina, ou rode `setup` de novo.
3. Reinicie o OpenCode e peça para ele usar o navegador.

O `setup` registra o Levitate com `opencode mcp add` e depois acrescenta um ajuste nessa entrada: um prazo de três minutos no OpenCode 1, para ele esperar a sua autorização, ou `"codemode": false` no OpenCode 2, para o modelo receber as ferramentas. Os seus comentários e os outros servidores ficam. O próprio `opencode mcp add` pode redistribuir os outros servidores em mais linhas.

O `uninstall` tira só a entrada que o `setup` criou. Se você pôs ajustes seus numa entrada de outra instalação, o `setup` não mexe nela e avisa.

## Codex

1. Instale o [Codex](https://github.com/openai/codex) e entre na sua conta, ou configure o seu provedor nele.
2. Instale o Levitate, ou rode `setup` de novo.
3. Reinicie o Codex.

O `setup` usa `codex mcp add`, e o `uninstall` usa `codex mcp remove`. A configuração é o `config.toml` da pasta `.codex` do seu usuário, ou de `CODEX_HOME`.

**O Codex também pergunta, por conta própria, antes de usar uma ferramenta de outro programa.** Na tela dele, você responde ali. No `codex exec`, que não tem tela, ele cancela a chamada em vez de perguntar. Para deixar passar, você pode acrescentar `default_tools_approval_mode = "approve"` à entrada do Levitate no `config.toml`. Aí só o Levitate pergunta, conforme o modo escolhido nele, e no Turbo quase nada pergunta. O `setup` não faz essa mudança por você.

O Codex desiste de uma ferramenta depois de 60 segundos, e uma autorização espera dois minutos. O comando não tem opção para isso, então o `setup` acrescenta uma linha à entrada que ele criou, `tool_timeout_sec = 180`, e confere se o Codex a lê. Se você registrou o Levitate à mão, o `doctor` avisa quando a linha falta.

Para pular um dos programas, rode `setup` com `--no-opencode` ou `--no-codex`. Para ver o que mudaria, acrescente `--dry-run`. O `doctor` confere os dois.

## Outro programa com MCP

Rode `mcp-config` na pasta do código para receber o bloco que vai colado no programa. Ele não leva chave nenhuma.

```powershell
node packages/bridge/dist/src/cli.js mcp-config
```

O padrão é a forma comum `mcpServers`. `--format vscode` imprime a forma do `mcp.json` do VS Code. `--format opencode` e `--format codex` imprimem o que vai nos arquivos deles, se você preferir fazer à mão. A forma do OpenCode é da versão 1. No OpenCode 2, acrescente `"codemode": false`.

No pacote para Windows, o comando é `node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" mcp-config`, no PowerShell.

Se o programa desiste de uma ferramenta em menos de dois minutos, aumente esse prazo: uma autorização espera esse tempo.

## Quando o programa cancela ou desiste

Quando o programa cancela uma chamada, chega ao prazo dele ou fecha, o Levitate tira o pedido do painel e não começa mais nada daquela chamada.

- **O que já foi feito continua feito.** Um lote pode ter executado alguns passos, e o passo em curso ainda pode terminar.
- **Repetir um pedido pode repetir uma ação já feita,** como um pagamento. Olhe a página antes de pedir de novo.
- Um programa que para de esperar sem cancelar nem fechar a ligação não dá sinal nenhum. O pedido fica na tela até acabarem os dois minutos, e autorizar ainda executa a ação.

## O que foi testado

"Testado" quer dizer executado no Windows 11, com o programa de verdade e um **modelo falso** que pedia ações fixas. Nenhum modelo de verdade foi chamado.

| Programa | Testado | Não testado |
|---|---|---|
| OpenCode 1.19.6 | `setup`, `doctor`, `uninstall`; abrir uma página, ler, preencher dois campos e um clique que pediu autorização, autorizada depois de 65 segundos; o painel disse "OpenCode" | Modelos de verdade; o aplicativo de mesa; macOS e Linux |
| OpenCode 2 beta (0.0.0-beta-19271) | O mesmo, com `opencode2 run`. As ferramentas não estavam no primeiro turno desse comando | Modelos de verdade; a tela interativa; o "code mode" dele, em que as ferramentas não apareceram |
| Codex 0.180.0 | O mesmo que no OpenCode, com `codex exec`; o painel disse "Codex". Desfazer deixou o arquivo de configuração exatamente como era | Modelos de verdade; a tela interativa, em que ele pergunta antes de cada ferramenta; o aplicativo de mesa; macOS e Linux |
| VS Code, Gemini CLI, Cline, Zed | Nada. O painel dá o nome deles pelo que o código-fonte diz que enviam | Tudo |
| Cursor, Windsurf e outros | Nada. O painel os chama de "Um agente externo" | Tudo |

As 18 ferramentas também foram conferidas contra as regras das APIs no formato da OpenAI, que o DeepSeek segue. Nenhum pedido foi feito a nenhuma delas.

## Termos de uso

Isto é o que lemos em 23 de dezembro de 2026, e não um parecer jurídico.

- O Levitate não lê nem copia a credencial de login de nenhum programa.
- Antigravity e Claude Code usam o Levitate por MCP, o caminho que cada um oferece para acrescentar ferramentas.
- O chat do painel executa o programa oficial `agy`, com o seu próprio login.
- Os [termos do Antigravity](https://antigravity.google/terms), seção 6, proíbem usar as credenciais dele em programas de terceiros fora do runtime oficial. Eles permitem o CLI em [modo headless](https://antigravity.google/docs/cli/headless) e servidores MCP.
- A [página do Claude Code sobre questões legais](https://code.claude.com/docs/en/legal-and-compliance) diz quem pode usar o login dele e para quê.

Nenhuma das duas empresas cita o Levitate, e os termos mudam. Confira você mesmo, junto com os de qualquer outro programa ou modelo que usar.
