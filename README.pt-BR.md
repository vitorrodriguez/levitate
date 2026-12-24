# Levitate Agent

[In English](README.md). O texto em inglês é a referência: se os dois disserem coisas diferentes, vale o inglês.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/motion-intro-dark.gif">
  <img src="docs/images/motion-intro-light.gif" width="840" alt="O nome Levitate Agent e o símbolo dele, um quadrado amarelo que flutua sobre uma linha, com a frase em inglês: Your AI agent, in your own Chrome.">
</picture>

**O agente de IA que você já usa, trabalhando no Chrome que você já usa.** Feito para formulários longos e repetidos, em sites com login.

## O seu próprio Chrome. Já logado.

- **Até 25 passos em uma chamada, até 30 arquivos de uma vez.** Menos tempo e menos tokens do que uma chamada para cada passo.
- **Trabalha só no próprio grupo de abas e pergunta antes de ações sensíveis.** O botão de parar fica na página enquanto ele trabalha.
- **Veja, ao vivo, o que cada agente ligado a ele está fazendo.**
- **Converse no painel lateral pelo Antigravity.** Sem chave de API.

**O modo Turbo não pergunta**, nem antes de pagar ou digitar uma senha. O modo padrão, Auto, se guia por palavras: pode deixar passar um botão, e não pergunta antes de mandar uma mensagem.

## Um formulário longo, em tempo real

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.gif">
  <img src="docs/images/hero-light.gif" width="840" alt="Uma pessoa pede, no painel lateral, o preenchimento de um cadastro inventado de seis etapas. Os contadores chegam a 55 campos e 18 arquivos. No botão que paga a taxa, o agente para e o painel pede autorização.">
</picture>

| | Nesta gravação | No uso real |
| :--- | :--- | :--- |
| **O quê** | Um formulário inventado: 55 campos, 18 arquivos | Dois cadastros de verdade, cada um com cerca de 58 campos, 22 cliques e 18 arquivos |
| **Tempo** | Cerca de 6 segundos, até o pedido de autorização | De 3 min 13 s a 4 min 43 s cada um |
| **Inclui a IA?** | Não. O agente é roteirizado, então é só o tempo do navegador | Sim. Cerca de 1 minuto disso foi o navegador |

*Nada foi acelerado. As duas medidas são do computador do autor, e o uso real foi no modo Turbo, sem espera por autorização. A página e o painel foram capturados separados e colocados lado a lado, aqui e na próxima gravação. O painel aparece em português se o seu navegador estiver em português.*

## Você no controle

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/demo-dark.gif">
  <img src="docs/images/demo-light.gif" width="840" alt="Em uma loja de café inventada, o agente acha a torra escura mais barata e põe no carrinho. Quando a pessoa manda fazer o pedido, ele para e mostra um pedido de autorização.">
</picture>

- **Só as abas do grupo.** Clique no ícone do Levitate em uma aba, ou arraste a aba para o grupo, para entregá-la. Arraste-a para fora para tomá-la de volta.
- **Você escolhe quando ele pergunta.** **Auto** pergunta antes do que parece pagamento, exclusão ou senha. **Perguntar sempre** pergunta antes de toda ação. **Turbo** faz quase tudo sem perguntar.
- **Você pode bloquear sites.** A lista, em Ajustes, Segurança, começa vazia.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/presence-dark.gif">
  <img src="docs/images/presence-light.gif" width="720" alt="O agente preenche um cadastro de fornecedor inventado. O Levitate desenha na página uma moldura, um ponteiro e um aviso com o botão de parar. A pessoa clica em parar e os campos restantes ficam vazios.">
</picture>

**Você vê onde ele trabalha e pode parar ali mesmo.** O botão de parar da página para tudo. No painel, dá para parar só uma conversa ou um agente. O que já foi feito não é desfeito.

## Use o seu agente

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/motion-prompt-dark.gif">
  <img src="docs/images/motion-prompt-light.gif" width="840" alt="Ilustração: no Antigravity, a pessoa escreve um pedido que cita uma skill. O agente preenche o formulário e anexa os arquivos no Chrome, e o Levitate pergunta antes de pagar a taxa.">
</picture>

*Ilustração: você pede no programa que já usa, com as suas skills, e acompanha no Chrome.*

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/motion-agents-dark.gif">
  <img src="docs/images/motion-agents-light.gif" width="720" alt="Ilustração: uma linha liga Antigravity, Claude Code, OpenCode e Codex, um de cada vez, à mesma janela do navegador.">
</picture>

O Levitate foi feito com o **Antigravity** e o **Claude Code**, e oferece as suas 18 ferramentas de navegador a qualquer programa que fale MCP. A conversa dentro do painel é só para o Antigravity. Nos outros programas, você pede por lá e acompanha pelo painel.

- O **OpenCode** e o **Codex** foram testados no Windows com um modelo falso, que pedia ações fixas: ler uma página, preencher e esperar a autorização. Nenhum modelo de verdade foi testado neles.
- O Codex também pergunta, por conta própria, antes de cada ferramenta. Os outros programas com MCP não foram testados.

Veja em [Outros programas e outros modelos](docs/AGENTS_AND_MODELS.pt-BR.md) os passos, os riscos e a lista completa de testes.

## Do seu jeito

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/personalize-dark.gif">
  <img src="docs/images/personalize-light.gif" width="340" alt="Nos ajustes, a pessoa alterna entre claro e escuro, experimenta três cores e três tamanhos de texto, e o painel muda na hora.">
</picture>

Claro ou escuro, três cores, três tamanhos de texto. O painel fala português e inglês.

## Antes de instalar

> O projeto não é oficial e não tem vínculo com o Google nem com a Anthropic. A IA escreveu o código, dirigida por uma pessoa. Há testes automáticos, mas ninguém de fora auditou a segurança, e não há garantia.

**Você deve saber**

- O agente usa essas abas com os seus logins. Não use em banco, saúde ou contas que não são suas.
- Uma página maliciosa pode tentar dar ordens a ele. O Levitate torna isso mais difícil, não impossível.
- O que ele lê vai para a empresa do modelo de IA que você usa.
- Por padrão, ele pergunta antes do que parece pagamento, exclusão ou senha. O reconhecimento é por palavras, então algum pode escapar, e **ele não pergunta antes de mandar uma mensagem**.

Leia os [avisos e cuidados](docs/WARNINGS.pt-BR.md) antes de instalar. Se quiser saber o que cada arquivo faz, há um [mapa do código](docs/CODE_MAP.md), em inglês.

**Você precisa de**

- **Windows.** Foi testado no Windows 11, com o Chromium, a base de código aberto do Chrome. No Google Chrome comum, preencheu formulários longos em um site real e anexou 18 arquivos de uma vez. A ligação automática do passo 2 funcionou nele, em um computador que já usava o Levitate; a primeira instalação não foi testada. No macOS e no Linux só rodaram os testes automáticos do código; ninguém usou ali.
- **[Google Chrome](https://www.google.com/chrome/)** e **[Node.js](https://nodejs.org/en/download) 20 ou mais novo**.
- **Pelo menos um agente, instalado e com login feito:** o [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) (`agy`), de que a conversa no painel precisa, ou o [Claude Code](https://code.claude.com/docs/en/setup). O Levitate não pede chave de API: ele usa a sua conta, com os limites dela.

## Instalar

### 1. Baixe o código e monte

Escolha uma pasta que você vai manter, porque o Levitate roda a partir dela. Abra o PowerShell nela e rode:

```powershell
git clone https://github.com/vitorrodriguez/levitate.git
cd levitate
npm.cmd ci
npm.cmd run build
```

Sem o Git, use **Code** e depois **Download ZIP**, nesta página. Extraia, abra o PowerShell na pasta extraída e rode as duas últimas linhas.

**Você deve ver** várias linhas de andamento, e nenhum erro no fim. Linhas com `warn` são normais. Se `npm.cmd` não for reconhecido, instale o Node.js, feche o PowerShell e abra de novo.

### 2. Ligue ao Chrome e aos seus agentes

```powershell
node packages/bridge/dist/src/cli.js setup
```

Isso inicia o programa local e o faz iniciar junto com o Windows, registra-o no Chrome do seu usuário e coloca o Levitate no Antigravity, no Claude Code, no OpenCode e no Codex, se os encontrar. Para ver as mudanças sem fazê-las, acrescente `--dry-run`.

**Você deve ver** uma lista do que foi feito e, no fim, o caminho de uma pasta. Você vai precisar dele no próximo passo. Os comandos do Levitate respondem em inglês.

### 3. Carregue a extensão

1. Abra `chrome://extensions` e ligue o **Modo do desenvolvedor**, no canto superior direito.
2. Clique em **Carregar sem compactação** e escolha a pasta do passo 2. Ela termina em `packages\extension\dist`.
3. Vá a um site qualquer e clique no ícone do Levitate. Ele pode estar no menu com a peça de quebra-cabeça.

**Você deve ver** a aba entrar em um grupo chamado "Levitate" e o painel abrir, com a palavra "Conectado" ao lado do nome. Se faltar alguma coisa, o painel diz o que é e como resolver.

Se o seu agente estava aberto, reinicie-o. Carregue a extensão em um perfil só do Chrome: com dois, um toma a ligação do outro.

Agora peça no painel, ou no seu agente:

> Use o Levitate para abrir example.com e me diga o que está escrito na página.

<details>
<summary><b>Se algo der errado</b></summary>

```powershell
node packages/bridge/dist/src/cli.js doctor
```

Ele não muda nada. Confere cada parte e diz como corrigir o que estiver errado. Se o painel não se ligar, abra **Ajustes**, **Avançado**, cole a chave que este comando mostra e clique em **Salvar e reconectar**:

```powershell
node packages/bridge/dist/src/cli.js token
```

Essa chave é uma senha: não a passe a ninguém. O `doctor` nunca mostra a chave, mas mostra pastas com o seu nome de usuário: tire-os antes de publicar o resultado dele em qualquer lugar.

Você pode rodar o `setup` de novo quando quiser, por exemplo depois de instalar outro agente. Ele mantém o que está certo e conserta o resto.

</details>

<details>
<summary><b>Pacote pronto para Windows</b></summary>

Se houver um pacote em [Releases](../../releases), ele substitui os passos 1 e 2: extraia o zip e abra "Install Levitate.cmd". Se aquela página estiver vazia, ainda não há nenhum. O instalador não foi testado em um computador limpo. Para rodar o `doctor` do pacote:

```powershell
node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" doctor
```

</details>

<details>
<summary><b>Atualizar</b></summary>

Se você instalou a partir do código, rode isto na pasta do Levitate:

```powershell
git pull
npm.cmd ci
npm.cmd run build
node packages/bridge/dist/src/cli.js setup --restart-daemon
```

Sem o Git, baixe o ZIP de novo, extraia por cima da mesma pasta e rode as três últimas linhas.

Depois clique na seta de recarregar do Levitate, em `chrome://extensions`, e reinicie os seus agentes se estavam abertos. O [changelog](CHANGELOG.md), em inglês, diz o que há de novo.

</details>

<details>
<summary><b>Desinstalar</b></summary>

1. Feche os agentes que usam o Levitate. Se um deles continuar aberto, ele inicia o Levitate de novo.
2. Rode o comando abaixo. Se você usou o pacote para Windows, rode "Uninstall Levitate.cmd" no lugar dele.
3. Em `chrome://extensions`, clique em **Remover** no Levitate.
4. Apague a pasta do Levitate.

```powershell
node packages/bridge/dist/src/cli.js uninstall
```

As suas configurações e o registro de ações ficam em `.agy-chrome-bridge`, na sua pasta de usuário. Para apagá-los também, acrescente `--purge` ao comando.

</details>

## Para quem é

**É para você, se** você preenche formulários longos várias vezes, em sites onde tem a sua própria conta, e já usa um agente de IA. No caminho, ele também lê páginas, compara tabelas e envia arquivos. A IA erra: confira o resultado quando ele importar.

**Não é para**

- banco, corretora ou saúde;
- contas que não são suas;
- navegação de uso geral;
- raspagem de dados.

## Próximos passos

São intenções, não promessas, e não têm data.

- **Receitas.** A IA aprende um formulário uma vez. O Levitate guarda o mapa de qual dado vai em qual campo, nunca os dados, e na próxima vez só chama a IA onde a página mudou.
- **Conferência com prova.** Depois de preencher, reler a página e comparar cada campo com os seus dados: certo, diferente ou vazio.
- **Neutralidade.** Continuar servindo a qualquer agente, com um só lugar para ver e parar todos.

## Precisamos de ajuda

O Levitate precisa de ajuda em três coisas:

1. **Mac e Linux.** Só foi testado no Windows. O início junto com o sistema, o instalador e o atualizador precisam ser adaptados.
2. **Um jeito mais fácil de instalar.** Hoje são comandos no PowerShell e a extensão carregada à mão.
3. **Segurança.** Precisa de quem entende de cibersegurança e de uma **revisão independente. Até agora não houve nenhuma.**

O [CONTRIBUTING.md](CONTRIBUTING.md#where-help-is-needed), em inglês, mostra um bom começo em cada uma. Você pode escrever em português. Para conversar ou dar uma ideia, use as [Discussions](../../discussions). Falha de segurança se avisa [em particular](SECURITY.md#reporting-a-vulnerability), nunca em uma issue pública.

## Por que existe

Vítor Rodrigues, usuário do Antigravity, tinha formulários enormes para preencher no trabalho. Queria que o Antigravity fizesse isso no Chrome dele, onde ele já está logado, porque os sites que ele usa derrubam a sessão toda hora. Ele não é programador de profissão, então construiu tudo conversando com a IA. Se isto inspirar uma versão oficial e mais segura, melhor ainda. [Leia a carta dele](docs/WHY.pt-BR.md).

## Como foi feito

Este projeto foi totalmente vibecodado, com amor, com Claude e Gemini (Claude Code e Antigravity), os maiores contribuidores. A fonte, a música e os sons estão nos [créditos](docs/CREDITS.pt-BR.md).

## Licença

[MIT](LICENSE). Qualquer um pode usar, mudar e vender, o Google inclusive, desde que mantenha o aviso de autoria.

[Privacidade](PRIVACY.md) · [Segurança](SECURITY.md) · [Arquitetura](ARCHITECTURE.md) · [Decisões](docs/DECISIONS.md) · [Visual](DESIGN.md) · [Código de conduta](CODE_OF_CONDUCT.md)

"Antigravity", "Claude", "Chrome" e os outros nomes de produtos pertencem aos seus donos.
