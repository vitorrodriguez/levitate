# Levitate

[In English](README.md). O texto em inglês é a referência: se os dois disserem coisas diferentes, vale o inglês.

**Um painel lateral para o Chrome em que um agente de IA lê páginas, clica e preenche formulários por você, só nas abas que você entregar, usando o Antigravity ou o Claude Code que você já tem.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/demo-dark.gif">
  <img src="docs/images/demo-light.gif" width="840" alt="Em uma loja de café inventada, a pessoa pede dois pacotes da torra escura mais barata. O agente acha, põe no carrinho e responde com uma tabela de preços. Quando a pessoa manda fazer o pedido, ele para e mostra um pedido de aprovação.">
</picture>

*A loja é inventada e as falas do agente foram roteirizadas para esta gravação. O painel, os cliques e o pedido de aprovação são os de verdade. A página e o painel foram capturados separados e colocados lado a lado. O painel aparece em português se o seu navegador estiver em português.*

> Este projeto foi totalmente vibecodado, com amor, com Claude e Gemini (Claude Code e Antigravity), os maiores contribuidores.

Na prática: a IA escreveu o código, dirigida por uma pessoa. Há testes automáticos, mas ninguém de fora auditou a segurança, e não há garantia. O projeto não é oficial e não tem vínculo com o Google nem com a Anthropic.

## Antes de instalar

**Você precisa de**

- **Windows.** Foi testado no Windows 11, com o Chromium, a base de código aberto do Chrome. No Google Chrome comum, preencheu formulários longos em um site real e anexou 18 arquivos de uma vez. A ligação automática do passo 2 ainda não foi testada nele. No macOS e no Linux nunca foi testado.
- **[Google Chrome](https://www.google.com/chrome/)** e **[Node.js](https://nodejs.org/en/download) 20 ou mais novo**.
- **Pelo menos um agente, instalado e com login feito:** o [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) (`agy`) ou o [Claude Code](https://code.claude.com/docs/en/setup). A conversa no painel lateral precisa do Antigravity. Só com o Claude Code, você dá as ordens por lá e acompanha pelo painel. O Levitate não pede chave de API: ele usa a sua conta, com os limites dela.

**Você deve saber**

- O agente usa essas abas com os seus logins. Não use em banco, saúde ou contas que não são suas.
- Uma página maliciosa pode tentar dar ordens a ele. O Levitate torna isso mais difícil, não impossível.
- O que ele lê vai para a empresa do modelo de IA que você usa.
- Por padrão, ele pergunta antes do que parece pagamento, exclusão ou senha. O reconhecimento é por palavras, então algum pode escapar, e **ele não pergunta antes de mandar uma mensagem**.

Leia os [avisos e cuidados](docs/WARNINGS.pt-BR.md) antes de instalar. Se quiser saber o que cada arquivo faz, há um [mapa do código](docs/CODE_MAP.md), em inglês.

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

Isso inicia o programa local e o faz iniciar junto com o Windows, registra-o no Chrome do seu usuário e coloca o Levitate no Antigravity e no Claude Code, se os encontrar. Para ver as mudanças sem fazê-las, acrescente `--dry-run`.

**Você deve ver** uma lista do que foi feito e, no fim, o caminho de uma pasta. Você vai precisar dele no próximo passo. Os comandos do Levitate respondem em inglês.

### 3. Carregue a extensão

1. Abra `chrome://extensions` e ligue o **Modo do desenvolvedor**, no canto superior direito.
2. Clique em **Carregar sem compactação** e escolha a pasta do passo 2. Ela termina em `packages\extension\dist`.
3. Vá a um site qualquer e clique no ícone do Levitate. Ele pode estar no menu com a peça de quebra-cabeça.

**Você deve ver** a aba entrar em um grupo chamado "Levitate" e o painel abrir, com um ponto verde ao lado do nome. Se faltar alguma coisa, o painel diz o que é e como resolver.

Se o Antigravity ou o Claude Code estava aberto, reinicie-o. Carregue a extensão em um perfil só do Chrome: com dois, um toma a ligação do outro.

### Se algo der errado

```powershell
node packages/bridge/dist/src/cli.js doctor
```

Ele não muda nada. Confere cada parte e diz como corrigir o que estiver errado. Se o painel não se ligar, abra **Ajustes**, **Avançado**, cole a chave que este comando mostra e clique em **Salvar e reconectar**:

```powershell
node packages/bridge/dist/src/cli.js token
```

Essa chave é uma senha: não a passe a ninguém. O `doctor` nunca mostra a chave, mas mostra pastas com o seu nome de usuário: tire-os antes de publicar o resultado dele em qualquer lugar.

Você pode rodar o `setup` de novo quando quiser. Ele mantém o que está certo e conserta o resto.

### Pacote pronto para Windows

Se houver um pacote em [Releases](../../releases), ele substitui os passos 1 e 2: extraia o zip e abra "Install Levitate.cmd". Se aquela página estiver vazia, ainda não há nenhum. O instalador não foi testado em um computador limpo. Para rodar o `doctor` do pacote:

```powershell
node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" doctor
```

## O que dá para pedir

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/ready-dark.png">
  <img src="docs/images/ready-light.png" width="380" alt="O painel lateral pronto, em inglês, com três exemplos do que pedir.">
</picture>

Escreva como escreveria para uma pessoa. Por exemplo:

- "Resuma a página desta aba."
- "Compare os planos deste site e ponha os preços em uma tabela."
- "Abra estas três lojas e me diga qual tem frete grátis."
- "Preencha este formulário com dados de exemplo e pare antes de enviar."
- "Passe pelas páginas desta lista e me dê os nomes e as datas."

Ele trabalha em segundo plano, então você pode ficar em outra aba ou programa. Também envia arquivos, lê tabelas e listas, escolhe datas e captura a tela. A IA erra: confira o resultado quando ele importar.

## Quem decide é você

<img src="docs/images/approval.pt-BR.png" width="380" alt="Um pedido de aprovação: clicar em Place order em pinekettle.example, com o texto em volta do botão e três respostas: Aprovar, Não aprovar e Aprovar tudo por 15 min.">

- **Só as abas do grupo.** Para entregar uma aba, clique no ícone do Levitate nela ou arraste-a para o grupo. Para tomá-la de volta, arraste-a para fora.
- **Ele pergunta antes.** Em Ajustes, Segurança, escolha **Auto** (pergunta antes do que parece arriscado), **Perguntar sempre** (pergunta antes de toda ação) ou **Turbo** (faz quase tudo sem perguntar, até digitar senha e pagar).
- **Parar.** O botão vermelho para a conversa que está na tela. "Parar tudo", no menu do painel, para todas.
- **Sites bloqueados.** Em Ajustes, Segurança, liste os sites que o agente nunca deve abrir. A lista começa vazia.

## Usar pelo Antigravity ou pelo Claude Code

O `setup` coloca o Levitate nos dois, com o nome `agy-chrome-bridge`. Reinicie o agente e peça por lá:

> Use o Levitate para abrir example.com e me diga o que está escrito na página.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/other-agent-dark.png">
  <img src="docs/images/other-agent-light.png" width="380" alt="O painel, em inglês, acompanhando o Claude Code: cada ação dele em pinekettle.example e um botão de parar.">
</picture>

O painel mostra o que esse agente está fazendo e em quais abas, e deixa você parar só ele. Se instalar um agente depois, rode o `setup` de novo.

O agente recebe 18 ferramentas, de ler uma página a um lote de ações. Elas estão descritas em [`packages/shared/src/tools.ts`](packages/shared/src/tools.ts), e o [ARCHITECTURE.md](ARCHITECTURE.md) mostra como as partes se ligam (os dois em inglês).

## Atualizar

Se você instalou a partir do código, rode isto na pasta do Levitate:

```powershell
git pull
npm.cmd ci
npm.cmd run build
node packages/bridge/dist/src/cli.js setup --restart-daemon
```

Sem o Git, baixe o ZIP de novo, extraia por cima da mesma pasta e rode as três últimas linhas.

Depois clique na seta de recarregar do Levitate, em `chrome://extensions`, e reinicie o Antigravity ou o Claude Code se estavam abertos. O [changelog](CHANGELOG.md), em inglês, diz o que há de novo.

## Desinstalar

1. Feche o Antigravity e o Claude Code. Se um deles continuar aberto, ele inicia o Levitate de novo.
2. Rode:

```powershell
node packages/bridge/dist/src/cli.js uninstall
```

3. Em `chrome://extensions`, clique em **Remover** no Levitate.
4. Apague a pasta do Levitate.

As suas configurações e o registro de ações ficam em `.agy-chrome-bridge`, na sua pasta de usuário. Para apagá-los também, acrescente `--purge` ao comando. Se você usou o pacote para Windows, rode "Uninstall Levitate.cmd" no lugar do passo 2.

## Contribuir

Ideias, avisos de erro e revisões são bem-vindos, principalmente revisões de segurança. Comece por [CONTRIBUTING.md](CONTRIBUTING.md). Problemas de segurança devem ser avisados em particular, como explica o [SECURITY.md](SECURITY.md#reporting-a-vulnerability). Esses documentos estão em inglês, mas você pode escrever em português.

[Privacidade](PRIVACY.md) · [Segurança](SECURITY.md) · [Decisões](docs/DECISIONS.md) · [Visual](DESIGN.md) · [Código de conduta](CODE_OF_CONDUCT.md) · [Licença MIT](LICENSE)

"Antigravity", "Claude" e "Chrome" pertencem aos seus donos.
