/**
 * Texts the person reads, in Portuguese and English, in the browser's language. It is their only place: the
 * panel and the notice over the page use them from here. `en` has the type of `pt`, so one missing in
 * either is a compile error.
 */
import { AGENT_LABELS, LET_CONTINUE, type ActionStep, type AgentLabel, type StepKind, type StepState } from '@agy-chrome/shared';

/**
 * Piece of a sentence copied from the page: the panel shows it highlighted and never mixes it with its own
 * text.
 */
export interface PageText {
  page: string;
}
export type Sentence = Array<string | PageText>;

/** Present, past and infinitive: "Clicando", "Clicou", "clicar". The complement comes next. */
type Verb = readonly [now: string, done: string, base: string];
type ShownStep = Pick<ActionStep, 'kind' | 'target' | 'host' | 'total'>;
type Phrase = [verb: Verb, object: (step: ShownStep, quote: (name: string) => string, now: boolean) => string];

const PT: Record<StepKind, Phrase> = {
  open: [['Abrindo', 'Abriu', 'abrir'], (s) => s.host ?? 'uma página'],
  read: [['Lendo', 'Leu', 'ler'], () => 'a página'],
  find: [['Procurando', 'Procurou', 'procurar'], (s, q) => (s.target ? q(s.target) : 'na página')],
  click: [['Clicando', 'Clicou', 'clicar'], (s, q) => (s.target ? `em ${q(s.target)}` : '')],
  fill: [['Preenchendo', 'Preencheu', 'preencher'], (s, q) => (s.target ? q(s.target) : 'um campo')],
  choose: [['Escolhendo', 'Escolheu', 'escolher'], (s, q) => `uma opção${s.target ? ` em ${q(s.target)}` : ''}`],
  check: [['Marcando', 'Marcou', 'marcar'], (s, q) => (s.target ? q(s.target) : 'uma opção')],
  uncheck: [['Desmarcando', 'Desmarcou', 'desmarcar'], (s, q) => (s.target ? q(s.target) : 'uma opção')],
  key: [['Apertando', 'Apertou', 'apertar'], (s) => s.target ?? 'uma tecla'],
  focus: [['Indo', 'Foi', 'ir'], (s, q) => `até ${s.target ? q(s.target) : 'um campo'}`],
  scroll: [['Rolando', 'Rolou', 'rolar'], () => 'a página'],
  wait: [['Esperando', 'Esperou', 'esperar'], () => 'a página'],
  download: [['Baixando', 'Baixou', 'baixar'], () => 'um arquivo'],
  look: [['Olhando', 'Olhou', 'olhar'], () => 'a tela'],
  upload: [['Enviando', 'Enviou', 'enviar'], () => 'um arquivo'],
  network: [['Lendo', 'Leu', 'ler'], () => 'os dados que o site recebeu'],
  tabs: [['Conferindo', 'Conferiu', 'conferir'], () => 'as abas'],
  switch_tab: [['Mudando', 'Mudou', 'mudar'], () => 'de aba'],
  close_tab: [['Fechando', 'Fechou', 'fechar'], () => 'uma aba'],
  search: [['Pesquisando', 'Pesquisou', 'pesquisar'], () => 'na web'],
  read_file: [['Lendo', 'Leu', 'ler'], () => 'um arquivo da pasta de trabalho'],
  write_file: [['Salvando', 'Salvou', 'salvar'], () => 'uma nota'],
  other: [
    ['Trabalhando', 'Fez', 'fazer'],
    (s, _q, now) => (now ? '' : s.total ? `${s.total} ações na página` : 'uma ação'),
  ],
};

const EN: Record<StepKind, Phrase> = {
  open: [['Opening', 'Opened', 'open'], (s) => s.host ?? 'a page'],
  read: [['Reading', 'Read', 'read'], () => 'the page'],
  find: [['Looking', 'Looked', 'look'], (s, q) => (s.target ? `for ${q(s.target)}` : 'around the page')],
  click: [['Clicking', 'Clicked', 'click'], (s, q) => (s.target ? q(s.target) : '')],
  fill: [['Filling in', 'Filled in', 'fill in'], (s, q) => (s.target ? q(s.target) : 'a field')],
  choose: [['Choosing', 'Chose', 'choose'], (s, q) => `an option${s.target ? ` in ${q(s.target)}` : ''}`],
  check: [['Checking', 'Checked', 'check'], (s, q) => (s.target ? q(s.target) : 'an option')],
  uncheck: [['Unchecking', 'Unchecked', 'uncheck'], (s, q) => (s.target ? q(s.target) : 'an option')],
  key: [['Pressing', 'Pressed', 'press'], (s) => s.target ?? 'a key'],
  focus: [['Moving', 'Moved', 'move'], (s, q) => `to ${s.target ? q(s.target) : 'a field'}`],
  scroll: [['Scrolling', 'Scrolled', 'scroll'], () => 'the page'],
  wait: [['Waiting', 'Waited', 'wait'], () => 'for the page'],
  download: [['Downloading', 'Downloaded', 'download'], () => 'a file'],
  look: [['Looking', 'Looked', 'look'], () => 'at the screen'],
  upload: [['Uploading', 'Uploaded', 'upload'], () => 'a file'],
  network: [['Reading', 'Read', 'read'], () => 'the data the site received'],
  tabs: [['Checking', 'Checked', 'check'], () => 'the tabs'],
  switch_tab: [['Switching', 'Switched', 'switch'], () => 'tabs'],
  close_tab: [['Closing', 'Closed', 'close'], () => 'a tab'],
  search: [['Searching', 'Searched', 'search'], () => 'the web'],
  read_file: [['Reading', 'Read', 'read'], () => 'a file in the workspace'],
  write_file: [['Saving', 'Saved', 'save'], () => 'a note'],
  other: [
    ['Working', 'Took', 'take'],
    (s, _q, now) => (now ? '' : s.total ? `${s.total} actions on the page` : 'an action'),
  ],
};

/**
 * Mark the name that came from the page. `cleanStepTarget` has already removed any private use character
 * from it.
 */
const [NAME_START, NAME_END] = ['\uE000', '\uE001'];

function phrases(
  table: Record<StepKind, Phrase>,
  aspas: (name: string) => string,
  words: { of: string; at: string; failed: string; denied: string; stopped: string; waiting: string }
) {
  // The quotes are the panel's: a button named `Entrar” em banco.example` must not be able to close them.
  const quote = (name: string): string => aspas(name.replace(/[“”„‟"]/g, "'"));
  const say = (step: ShownStep, tense: 0 | 1 | 2, named = quote): string => {
    const [verb, object] = table[step.kind];
    return `${verb[tense]} ${object(step, named, tense === 0)}`.trim();
  };
  const row = (step: ShownStep & { state: StepState }, named = quote): string => {
    if (step.state === 'waiting') return say(step, 0, named);
    if (step.state === 'error') return `${words.failed} ${say(step, 2, named)}`;
    if (step.state === 'denied') return `${words.denied} ${say(step, 2, named)}`;
    if (step.state === 'stopped') return `${words.stopped} ${say(step, 2, named)}`;
    return step.state === 'done' ? say(step, 1, named) : say(step, 0, named);
  };
  return {
    /** What is happening and where it is in the batch: "Clicando em “Entrar”", "3 de 6". */
    now: (step: ShownStep & Partial<Pick<ActionStep, 'state' | 'index'>>): [what: string, place?: string] => {
      if (step.state === 'waiting') return [words.waiting];
      return step.total && step.index
        ? [say(step, 0), `${step.index} ${words.of} ${step.total}`]
        : [`${say(step, 0)}…`];
    },
    /** A line of the list, after it happens. */
    row: (step: ShownStep & { state: StepState }): string => row(step),
    /**
     * The line with the site, for someone not in the conversation: "Clicando em “Entrar” em loja.example".
     */
    at: (step: ShownStep & { state: StepState }): Sentence => {
      const what = step.state === 'waiting' ? words.waiting : row(step, (name) => quote(`${NAME_START}${name}${NAME_END}`));
      const place = step.host && (step.kind !== 'open' || step.state === 'waiting') ? ` ${words.at} ${step.host}` : '';
      return `${what}${place}`
        .split(/(\uE000[^\uE001]*\uE001)/)
        .filter(Boolean)
        .map((part) => (part.startsWith(NAME_START!) ? { page: part.slice(1, -1) } : part));
    },
  };
}

/** `other`: what to call an unrecognized one, when alone and from the second on. */
function agentName({ agent, n }: AgentLabel, other: readonly [one: string, more: string]): string {
  // A name this version does not know falls in the generic one.
  const name = agent !== 'other' && Object.hasOwn(AGENT_LABELS, agent) ? AGENT_LABELS[agent] : other[n > 1 ? 1 : 0];
  return n > 1 ? `${name} ${n}` : name;
}

function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`
    : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

const pt = {
  htmlLang: 'pt-BR',
  /** Last word of the notice over the page. */
  page: { done: 'Pronto', stopped: 'Parado' },
  panel: {
    heroCaption: 'O que você quer fazer no navegador?',
    connection: 'Ligação com o programa local',
    connected: 'ligado',
    disconnected: 'desligado',
    addTab: 'Pôr a aba atual no grupo do Levitate',
    handoff: 'Abrir esta conversa no Antigravity',
    menu: 'Mais opções',
    /** State in words, beside the name. */
    state: (connected: boolean, tabs: number): string =>
      !connected ? 'Desconectado' : tabs === 0 ? 'Conectado' : tabs === 1 ? 'Conectado, 1 aba' : `Conectado, ${tabs} abas`,
    adoptFailed: 'Não deu para pôr esta aba no grupo. Páginas do Chrome e sites bloqueados não entram.',
  },
  step: phrases(PT, (name) => `“${name}”`, {
    of: 'de',
    at: 'em',
    failed: 'Não conseguiu',
    denied: 'Sem sua aprovação:',
    stopped: 'Interrompido:',
    waiting: 'Esperando sua aprovação',
  }),
  status: {
    thinking: 'Pensando…',
    writing: 'Escrevendo a resposta…',
    /** After the turn: "6 ações em 12 s". */
    /** How long one step took. */
    took: (ms: number): string => (ms < 950 ? `${(Math.max(ms, 50) / 1000).toFixed(1).replace('.', ',')} s` : duration(ms)),
    summary: (actions: number, ms: number | undefined): string => {
      const count = actions === 0 ? 'Nenhuma ação' : actions === 1 ? '1 ação' : `${actions} ações`;
      return ms === undefined ? count : `${count} em ${duration(ms)}`;
    },
    stopped: 'Você parou',
    noSteps: 'Nenhuma ação ainda',
    notApproved: 'Não autorizado',
  },
  chat: {
    empty: '(Terminou sem escrever nada.)',
    lost: 'O servidor local reiniciou no meio, e esta resposta foi interrompida. Mande a mensagem de novo.',
    updating: 'O Levitate está trocando de versão. Espere alguns segundos e mande de novo.',
    notConnected: 'O painel não está ligado ao servidor local. Espere a ligação voltar e mande de novo.',
    busy: 'Esta conversa ainda está trabalhando. Pare ou espere terminar antes de mandar outra mensagem.',
    untitled: 'Conversa',
    placeholder: 'O que você quer fazer?',
    send: 'Enviar mensagem',
    stop: 'Parar',
    newChat: 'Nova conversa',
    jumpToEnd: 'Ir para o fim',
    log: 'Conversa',
  },
  tabs: {
    label: 'Abas em uso',
    goTo: (title: string) => `Ir para a aba: ${title}`,
    agentHere: 'o agente está aqui',
    untitled: 'Aba sem título',
  },
  history: {
    title: 'Conversas recentes',
    empty: 'Nenhuma conversa ainda. As que você começar aqui ficam nesta lista.',
    clear: 'Limpar',
    close: 'Fechar conversas recentes',
    remove: (title: string) => `Apagar a conversa: ${title}`,
    running: 'Trabalhando agora',
    othersRunning: (n: number) => (n === 1 ? 'Outra conversa está trabalhando' : `Outras ${n} conversas estão trabalhando`),
    messages: (n: number) => (n === 1 ? '1 mensagem' : `${n} mensagens`),
    ago: (ms: number): string => {
      const minutes = Math.floor(Math.max(0, ms) / 60_000);
      if (minutes < 1) return 'agora';
      if (minutes < 60) return `há ${minutes} min`;
      if (minutes < 1_440) return `há ${Math.floor(minutes / 60)} h`;
      const days = Math.floor(minutes / 1_440);
      return days === 1 ? 'ontem' : `há ${days} dias`;
    },
  },
  agents: {
    name: (who: AgentLabel) => agentName(who, ['Um agente externo', 'Agente externo']),
    /** In the action log. */
    by: (who: AgentLabel) =>
      who.agent === 'other' && who.n === 1 ? 'Por um agente externo' : `Pelo ${agentName(who, ['', 'agente externo'])}`,
    list: 'Agentes abertos fora do painel',
    inUse: (name: string) => `${name} em uso`,
    more: (n: number) => (n === 1 ? 'Mais 1 agente em uso' : `Mais ${n} agentes em uso`),
    see: (name: string) => `Ver o que está fazendo: ${name}`,
    actions: (n: number) => (n === 0 ? 'nenhuma ação' : n === 1 ? '1 ação' : `${n} ações`),
    outside: 'Aberto fora do painel',
    working: 'Trabalhando agora',
    lastAction: (ago: string) => (ago ? `Última ação ${ago}` : 'Última ação há menos de 1 min'),
    ended: 'Esta sessão terminou',
    isStopped: (name: string) => `${name} está parado`,
    stopped: 'Parado por você',
    triedAgain: 'Tentou continuar e foi recusado',
    stop: 'Parar',
    stopWho: (name: string) => `Parar: ${name}`,
    allow: LET_CONTINUE.pt as string,
    allowWho: (name: string) => `${LET_CONTINUE.pt}: ${name}`,
    failed: 'Não deu certo. Espere a ligação com o programa local voltar e tente de novo.',
    why: 'Aqui você só acompanha. Para falar com este agente, use o programa em que ele foi aberto.',
    whyStopped: 'Tudo o que ele tentar no navegador é recusado até você deixar continuar ou abrir o agente de novo.',
    log: 'Ações do agente',
    back: 'Voltar para a conversa',
    dropped: (n: number) => (n === 1 ? 'A ação mais antiga já saiu desta lista.' : `As ${n} ações mais antigas já saíram desta lista.`),
    partial: 'O Chrome reiniciou a extensão no meio: as ações de antes não estão aqui.',
  },
  models: {
    model: 'Modelo',
    auto: 'Automático',
    autoHint: 'O Antigravity escolhe o modelo.',
    recent: 'Recentes',
    groups: { gemini: 'Gemini', claude: 'Claude', orchestrator: 'Orquestradores', other: 'Outros' },
    efforts: { low: 'Baixo', medium: 'Médio', high: 'Alto', xhigh: 'Extra' },
    effort: 'esforço',
    refresh: 'Atualizar lista',
    refreshing: 'Buscando…',
    loading: 'Buscando a lista de modelos…',
    saved: (when: string) => `Não deu para atualizar. Esta é a última lista obtida${when ? `, em ${when}` : ''}.`,
    none: 'O programa do Antigravity não devolveu a lista de modelos, então só há o Automático.',
    keeps: (name: string) => `Sua escolha (${name}) continua valendo.`,
    offline: 'Sem ligação com o programa local.',
    gone: (name: string) => `O modelo ${name} saiu da lista. Voltei para o Automático.`,
    dismiss: 'Fechar aviso',
  },
  menu: {
    adopt: 'Pôr a aba atual no grupo',
    newTab: 'Abrir aba nova no grupo',
    handoff: 'Abrir no Antigravity',
    activity: 'O que o agente fez',
    settings: 'Ajustes',
    about: 'Sobre o Levitate',
    stopAll: 'Parar tudo',
  },
  safety: {
    chip: { confirm_sensitive: 'Auto', group_auto: '⚡ Turbo', confirm_all: 'Perguntar' },
    chipHint: {
      confirm_sensitive: 'Auto: pergunta só antes de coisas arriscadas, como senha ou pagamento. Clique para mudar para Turbo.',
      group_auto: 'Turbo: age na página sem perguntar. Clique para mudar para Perguntar.',
      confirm_all: 'Perguntar: pergunta antes de toda ação. Clique para mudar para Auto.',
    },
  },
  settings: {
    title: 'Ajustes',
    close: 'Fechar ajustes',
    tabs: { general: 'Geral', security: 'Segurança', advanced: 'Avançado' },
    saved: 'Salvo.',
    saveFailed: 'Não deu para salvar. Tente de novo.',
    groupNameRefused: 'O nome do grupo não pode ter *, ? nem \\. Ficou o anterior.',
    theme: 'Tema',
    themes: { system: 'Igual ao do computador', light: 'Claro', dark: 'Escuro' },
    themeColor: 'Cor do tema',
    themeColors: { signal: 'Sinal', bottle: 'Garrafa', plum: 'Ameixa' },
    textSize: 'Tamanho do texto',
    textSizes: { compact: 'Compacto', normal: 'Normal', large: 'Grande' },
    follow: 'Acompanhar a aba em uso',
    followHint: 'O Chrome passa a mostrar a aba em que o agente está trabalhando.',
    checkUpdates: 'Avisar quando houver versão nova',
    checkUpdatesHint: 'No máximo uma vez por dia e ao abrir o “Sobre”, o programa pergunta ao GitHub qual é a última versão. O pedido não leva nada sobre você, mas o GitHub vê o seu endereço IP.',
    group: 'Grupo de abas',
    groupName: 'Nome',
    groupColor: 'Cor',
    colors: { blue: 'Azul', cyan: 'Ciano', green: 'Verde', purple: 'Roxo', pink: 'Rosa', orange: 'Laranja', yellow: 'Amarelo', red: 'Vermelho', grey: 'Cinza' },
    maxTabs: 'Máximo de abas (1 a 15)',
    backup: 'Cópia de segurança',
    backupHint: 'Conversas e ajustes em um arquivo. A chave de ligação e a porta ficam de fora.',
    exportButton: 'Exportar',
    importButton: 'Importar',
    exported: 'Arquivo salvo na pasta de downloads.',
    exportFailed: 'Não deu para exportar.',
    importNotOurs: 'Este arquivo não é uma exportação do Levitate.',
    importOtherVersion: 'Este arquivo é de outra versão do Levitate. Atualize a extensão.',
    importTooBig: 'Este arquivo é grande demais para ser uma exportação do Levitate.',
    importFailed: 'Não deu para importar.',
    imported: (n: number) => (n === 0 ? 'Nenhuma conversa entrou.' : n === 1 ? 'Entrou 1 conversa.' : `Entraram ${n} conversas.`),
    importedSettings: (names: string) => `Ajustes aplicados: ${names}.`,
    refusedSessions: (n: number) =>
      n === 1 ? '1 conversa ficou de fora: já está aqui, está incompleta ou passa do limite de 30.' : `${n} conversas ficaram de fora: já estão aqui, estão incompletas ou passam do limite de 30.`,
    refusedSettings: (names: string) => `Não aplicados, porque deixariam a proteção mais fraca: ${names}. Se quiser, mude à mão.`,
    names: {
      safetyMode: 'modo de aprovação', useSandbox: 'modo isolado', groupTitle: 'nome do grupo', groupColor: 'cor do grupo',
      theme: 'tema', themeColor: 'cor do tema', textSize: 'tamanho do texto', maxGroupTabs: 'máximo de abas', selectedModel: 'modelo', blockedDomains: 'sites bloqueados',
      followActiveTab: 'acompanhar a aba', checkUpdates: 'aviso de versão nova',
    },
    mode: 'Quando o agente pergunta antes de agir',
    modes: {
      confirm_sensitive: ['Auto (recomendado)', 'Pergunta antes de digitar senha, pagar, comprar, transferir ou excluir. Reconhece pelas palavras da página, então enviar uma mensagem passa sem pergunta.'],
      confirm_all: ['Perguntar sempre', 'Pergunta antes de toda ação na página. Ler o texto e olhar a tela continuam sem pergunta.'],
      group_auto: ['Turbo', 'Faz tudo na página sem perguntar, até digitar senha e clicar em “Pagar” ou “Excluir”.'],
    },
    turboLimits: 'Mesmo no Turbo, o agente não sai do grupo de abas, não abre sites bloqueados, não mexe em arquivos sensíveis e pergunta antes de enviar um programa ou arquivo compactado.',
    turboPersist: 'Manter o Turbo ligado depois de fechar o Chrome',
    grant: 'Liberação de 15 minutos',
    grantNone: 'Nenhuma ativa. Você a concede no próprio pedido de aprovação.',
    grantLeft: (time: string) => `Ativa: faltam ${time}.`,
    grantEnd: 'Encerrar agora',
    blocked: 'Sites bloqueados',
    blockedHint: 'Um endereço por linha. O agente não abre nem usa esses sites.',
    blockedPlaceholder: 'meubanco.com.br',
    sandbox: 'Modo isolado do agente (recomendado)',
    sandboxHint: 'Abre o agente do painel com as restrições do Antigravity (--sandbox).',
    connectionHint: 'Normalmente o Levitate preenche isto sozinho. Só mude se a ligação não funcionar.',
    token: 'Chave de ligação (token)',
    tokenPlaceholder: 'Cole a chave aqui',
    tokenCommand: 'Para ver a chave, na pasta do Levitate, rode:',
    show: 'Mostrar',
    hide: 'Ocultar',
    port: 'Porta',
    extensionId: 'Identificador da extensão',
    reconnect: 'Salvar e reconectar',
    reconnecting: 'Salvo. Ligando de novo…',
  },
  common: {
    copy: 'Copiar',
    copied: 'Copiado',
    copyFailed: 'Não deu para copiar. Selecione o texto e copie.',
    failed: 'Não deu certo. Tente de novo.',
  },
  setup: {
    title: 'Falta pouco para começar',
    lost: 'A ligação caiu',
    versions: 'Troca de versão',
    server: 'Programa local',
    extension: 'Extensão',
    agent: 'Agente',
    states: {
      server: {
        running: 'O programa do Levitate está ligado neste computador.',
        starting: 'Ligando o programa do Levitate…',
        stopped: 'O programa do Levitate está desligado.',
        port_busy: 'Outro programa está ocupando o lugar do Levitate neste computador.',
        outdated: 'O programa e a extensão estão em versões diferentes.',
        updating: 'Trocando a versão do Levitate…',
        unknown: 'Ainda não sei se o programa do Levitate está ligado.',
      },
      extension: {
        connected: 'A extensão está ligada ao programa.',
        connecting: 'Ligando a extensão ao programa…',
        disconnected: 'A extensão ainda não se ligou ao programa.',
        no_token: 'Falta a chave que liga a extensão ao programa.',
        refused: 'O programa recusou a chave guardada na extensão.',
      },
      agent: {
        found: 'O Antigravity (agy) está instalado.',
        missing: 'Não achei o Antigravity (agy) neste computador.',
        unknown: 'Vou conferir o Antigravity quando o programa estiver ligado.',
      },
    },
    otherProfile: 'Outro perfil do Chrome com o Levitate assumiu a ligação.',
    start: 'Ligar o programa',
    retry: 'Tentar de novo',
    openSettings: 'Abrir ajustes',
    install: 'Abra a pasta do Levitate em um terminal e rode:',
    update: 'Para atualizar, rode na pasta do Levitate:',
    reload: 'Recarregar a extensão',
    reloadHint: 'O painel fecha. Clique no ícone do Levitate para abrir de novo.',
    restart: 'Reiniciar o programa',
    serverWorking: 'O agente está trabalhando. Espere ele terminar para reiniciar.',
    diagnose: 'Para saber o que é, rode na pasta do Levitate:',
    installAgent: 'Instale o Antigravity, depois confira no terminal:',
    ok: ['pronto', 'aguarde', 'precisa de você'],
  },
  examples: {
    title: 'Experimente pedir',
    list: [
      'Resuma a página que está nesta aba',
      'Procure nesta loja o fone de ouvido mais barato',
      'Preencha este formulário com dados de exemplo e pare antes de enviar',
    ],
  },
  approval: {
    title: 'Aprovar esta ação?',
    /** Only in an outside agent's request. */
    by: (name: string) => `Quem pede: ${name}`,
    wants: (site: string | undefined) => (site ? `Em ${site}, o agente quer:` : 'O agente quer:'),
    on: (site: string) => ` em ${site}`,
    act: {
      click: (t: PageText | null): Sentence => (t ? ['Clicar em ', t] : ['Clicar em um elemento']),
      fill: (t: PageText | null): Sentence => (t ? ['Preencher o campo ', t] : ['Preencher um campo']),
      password: (t: PageText | null): Sentence => (t ? ['Digitar uma senha em ', t] : ['Digitar uma senha']),
      choose: (t: PageText | null): Sentence => (t ? ['Escolher uma opção em ', t] : ['Escolher uma opção']),
      check: (t: PageText | null): Sentence => (t ? ['Marcar ', t] : ['Marcar uma opção']),
      uncheck: (t: PageText | null): Sentence => (t ? ['Desmarcar ', t] : ['Desmarcar uma opção']),
      key: (key: string | undefined): Sentence => [key ? `Apertar a tecla ${key}` : 'Digitar no teclado'],
      keyOn: (key: string, target: PageText): Sentence => [`Apertar a tecla ${key} em `, target],
      open: (site: string | undefined): Sentence => [site ? `Abrir ${site}` : 'Abrir uma aba em branco'],
      close: (t: PageText | null, n: number): Sentence => (n > 1 ? [`Fechar ${n} abas`] : t ? ['Fechar a aba ', t] : ['Fechar uma aba']),
      tab: (t: PageText | null): Sentence => (t ? ['Passar a usar a aba ', t] : ['Passar a usar outra aba']),
      upload: (files: PageText[], more: number): Sentence =>
        files.length === 0 ? ['Enviar um arquivo'] : ['Enviar do seu computador: ', ...files.flatMap((f, i) => (i > 0 ? [', ', f] : [f])), ...(more === 0 ? [] : [more === 1 ? ' e mais 1 arquivo' : ` e mais ${more} arquivos`])],
      scroll: (): Sentence => ['Rolar a página'],
      network: (): Sentence => ['Ler os dados que o site recebe por trás da tela'],
      other: (t: PageText | null): Sentence => (t ? ['Agir sobre ', t] : ['Fazer uma ação na página']),
    },
    why: {
      password: 'Senha sempre pede a sua aprovação.',
      sensitive_field: 'O campo parece guardar um dado sensível.',
      confirmation: 'Marcar isso confirma algo importante.',
      high_impact: 'Isso pode pagar, comprar, transferir, excluir ou encerrar algo.',
      file: 'O arquivo não é um documento comum. Pode ser um programa ou um compactado.',
      ask_all: 'Você pediu para ser perguntado antes de toda ação.',
      frame: 'A ação cai em uma área de outro site, que não dá para inspecionar.',
      other: 'Esta ação precisa da sua aprovação.',
    },
    place: (t: PageText): Sentence => ['Texto da página em volta: ', t],
    trigger: (t: PageText): Sentence => ['O motivo da pergunta: ', t],
    oddFiles: (n: number) => (n === 1 ? 'O primeiro não é um documento comum.' : `Os ${n} primeiros não são documentos comuns.`),
    frameFrom: (t: PageText): Sentence => ['A área foi aberta de ', t],
    frameUnknown: 'Não dá para saber o endereço da área.',
    frameWarning: 'Ela pode estar mostrando outra página agora e não dá para inspecionar. Sua aprovação vale para todos os passos deste pedido dentro dela, até ela carregar outra página.',
    hidden: (n: number) => (n === 1 ? 'E mais 1 passo deste mesmo pedido.' : `E mais ${n} passos deste mesmo pedido.`),
    waiting: (n: number) => (n === 1 ? 'Há mais 1 pedido na fila.' : `Há mais ${n} pedidos na fila.`),
    fromPage: 'O destaque entre aspas é texto copiado da página, não do Levitate.',
    timeout: 'Sem resposta em 2 minutos, nada é feito.',
    approve: 'Aprovar',
    grant: 'Aprovar tudo por 15 min',
    grantHint: 'Aprova esta e todas as ações desta conversa por 15 minutos. O modo de aprovação não muda.',
    grantHintAgent: (name: string) => `Aprova esta e todas as ações desta sessão por 15 minutos: ${name}. O modo de aprovação não muda.`,
    deny: 'Não aprovar',
  },
  activity: {
    title: 'O que o agente fez',
    close: 'Fechar o registro de ações',
    clear: 'Limpar',
    empty: 'Nada ainda. Cada ação do agente no navegador aparece aqui.',
    status: { ok: 'Feito', error: 'Falhou', denied: 'Não aprovado', running: 'Em andamento', pending_approval: 'Esperando você' },
    from: { sidepanel: 'Pelo painel', mcp: 'Por um agente externo' },
    details: 'Detalhes técnicos',
    batch: (n: number, site: string | undefined) => `${n} ações ${site ? `em ${site}` : 'na página'}`,
  },
  about: {
    title: 'Sobre o Levitate',
    close: 'Fechar',
    version: (v: string) => `Versão ${v}`,
    vibe: 'Este projeto foi totalmente vibecodado, com amor, com Claude e Gemini (Claude Code e Antigravity), os maiores contribuidores.',
    unofficial: 'Projeto não oficial, sem vínculo com o Google nem com a Anthropic. Sem auditoria de segurança independente e sem garantia.',
    warnings: 'Avisos e cuidados',
    repository: 'Código no GitHub',
  },
  update: {
    available: (v: string) => `Versão ${v} disponível`,
    see: 'Ver o que mudou',
    details: 'Ver detalhes',
    menu: (v: string) => `Atualizar para a ${v}`,
    install: (v: string) => `Atualizar para a ${v}`,
    hint: 'O painel fecha e o Levitate volta em alguns segundos. Depois, clique no ícone dele para abrir de novo. Suas conversas e ajustes continuam.',
    permissions: (names: string) => `Esta versão usa permissões do Chrome que a atual não usa: ${names}.`,
    latest: 'Você está na versão mais nova.',
    check: 'Procurar versão nova',
    checked: (when: string) => `Última busca: ${when}.`,
    clone: 'Esta cópia foi montada a partir do código. Para atualizar, rode na pasta dela, nesta ordem:',
    cloneAfter: 'Depois, recarregue a extensão em chrome://extensions e reinicie o Antigravity ou o Claude Code.',
    cancel: 'Cancelar',
    follow: 'Acompanhar',
    phases: {
      checking: 'Procurando versão nova…',
      downloading: 'Baixando a versão nova…',
      verifying: 'Conferindo o que foi baixado…',
      waiting: 'Tudo pronto. Esperando o agente terminar para trocar…',
      applying: 'Trocando os arquivos…',
      restarting: 'Reiniciando o Levitate…',
    },
    back: (v: string) => `Voltar para a ${v}`,
    backHint: 'Usa a cópia guardada neste computador, sem internet. As conversas e os ajustes continuam.',
    updated: (v: string) => `Levitate atualizado para a versão ${v}.`,
    rolledBack: (v: string) => `Você voltou para a versão ${v}.`,
    failed: 'Não deu para trocar de versão.',
    seeWhy: 'Ver o motivo',
    stays: (v: string) => `Você continua na versão ${v}.`,
    dismiss: 'Dispensar o aviso',
    errors: {
      offline: 'Não deu para falar com o GitHub. Confira a internet e tente de novo.',
      server: 'O GitHub não entregou a versão nova. Tente mais tarde.',
      too_slow: 'O download parou no meio. Confira a internet e tente de novo.',
      signature: 'A versão nova não tem a assinatura do Levitate. Por segurança, não foi instalada.',
      damaged: 'O arquivo da versão nova não é o esperado. Por segurança, não foi instalado.',
      not_newer: 'Você já tem esta versão ou uma mais nova.',
      nothing: 'Não há versão para instalar. Procure de novo.',
      busy: 'O agente ainda está trabalhando. Espere ele terminar e tente de novo.',
      disk: 'Falta espaço no disco. Libere espaço e tente de novo.',
      in_use: 'Outro programa está usando os arquivos do Levitate. Feche-o ou reinicie o computador, e tente de novo.',
      node: 'A versão nova precisa de um Node.js mais novo. Atualize o Node.js e tente de novo.',
      self_check: 'A versão nova não funcionou neste computador, então não foi instalada.',
      server_did_not_start: 'A outra versão não ligou, e a que você tinha voltou.',
      extension_did_not_return: 'A extensão da versão nova não abriu a tempo, e a anterior voltou.',
      unknown: 'Algo deu errado no meio da troca.',
    },
  },

  handoff: {
    title: 'Abrir no Antigravity',
    empty: 'Envie ao menos uma mensagem nesta conversa antes.',
    ask: 'Abrir esta conversa no Antigravity?',
    detail: (title: string, n: number) => `${title} (${n === 1 ? '1 mensagem' : `${n} mensagens`})`,
    note: 'Cria uma conversa no Antigravity e traz a janela dele para a frente.',
    open: 'Abrir',
    sending: 'Enviando…',
    copyPrompt: 'Copiar o resumo',
    cancel: 'Cancelar',
    close: 'Fechar',
    sent: 'Conversa enviada ao Antigravity',
    unavailable: 'O Antigravity não está disponível',
    notConnected: 'Sem ligação com o programa local.',
  },
};

export type Texts = typeof pt;

const en: Texts = {
  htmlLang: 'en',
  page: { done: 'Done', stopped: 'Stopped' },
  panel: {
    heroCaption: 'What do you want done in the browser?',
    connection: 'Connection to the local program',
    connected: 'connected',
    disconnected: 'disconnected',
    addTab: 'Add the current tab to the Levitate group',
    handoff: 'Open this conversation in Antigravity',
    menu: 'More options',
    state: (connected, tabs) =>
      !connected ? 'Disconnected' : tabs === 0 ? 'Connected' : tabs === 1 ? 'Connected, 1 tab' : `Connected, ${tabs} tabs`,
    adoptFailed: 'Could not add this tab to the group. Chrome pages and blocked sites cannot join.',
  },
  step: phrases(EN, (name) => `“${name}”`, {
    of: 'of',
    at: 'on',
    failed: 'Couldn’t',
    denied: 'Without your approval:',
    stopped: 'Interrupted:',
    waiting: 'Waiting for your approval',
  }),
  status: {
    thinking: 'Thinking…',
    writing: 'Writing the answer…',
    took: (ms) => (ms < 950 ? `${(Math.max(ms, 50) / 1000).toFixed(1)} s` : duration(ms)),
    summary: (actions, ms) => {
      const count = actions === 0 ? 'No actions' : actions === 1 ? '1 action' : `${actions} actions`;
      return ms === undefined ? count : `${count} in ${duration(ms)}`;
    },
    stopped: 'You stopped it',
    noSteps: 'No actions yet',
    notApproved: 'Not approved',
  },
  chat: {
    empty: '(Finished without writing anything.)',
    lost: 'The local server restarted halfway and this answer was interrupted. Send the message again.',
    updating: 'Levitate is switching versions. Wait a few seconds and send again.',
    notConnected: 'The panel is not connected to the local server. Wait for it to reconnect and send again.',
    busy: 'This conversation is still working. Stop it or wait before sending another message.',
    untitled: 'Conversation',
    placeholder: 'What do you want to get done?',
    send: 'Send message',
    stop: 'Stop',
    newChat: 'New conversation',
    jumpToEnd: 'Jump to the end',
    log: 'Conversation',
  },
  tabs: {
    label: 'Tabs in use',
    goTo: (title) => `Go to tab: ${title}`,
    agentHere: 'the agent is here',
    untitled: 'Untitled tab',
  },
  history: {
    title: 'Recent conversations',
    empty: 'No conversations yet. The ones you start here show up in this list.',
    clear: 'Clear',
    close: 'Close recent conversations',
    remove: (title) => `Delete conversation: ${title}`,
    running: 'Working now',
    othersRunning: (n) => (n === 1 ? 'Another conversation is working' : `${n} other conversations are working`),
    messages: (n) => (n === 1 ? '1 message' : `${n} messages`),
    ago: (ms) => {
      const minutes = Math.floor(Math.max(0, ms) / 60_000);
      if (minutes < 1) return 'just now';
      if (minutes < 60) return `${minutes} min ago`;
      if (minutes < 1_440) return `${Math.floor(minutes / 60)} h ago`;
      const days = Math.floor(minutes / 1_440);
      return days === 1 ? 'yesterday' : `${days} days ago`;
    },
  },
  agents: {
    name: (who) => agentName(who, ['An outside agent', 'Outside agent']),
    by: (who) => `By ${agentName(who, ['an outside agent', 'outside agent'])}`,
    list: 'Agents opened outside the panel',
    inUse: (name) => `${name} is working`,
    more: (n) => (n === 1 ? '1 more agent is working' : `${n} more agents are working`),
    see: (name) => `See what it is doing: ${name}`,
    actions: (n) => (n === 0 ? 'no actions' : n === 1 ? '1 action' : `${n} actions`),
    outside: 'Opened outside the panel',
    working: 'Working now',
    lastAction: (ago) => (ago ? `Last action ${ago}` : 'Last action less than 1 min ago'),
    ended: 'This session is over',
    isStopped: (name) => `${name} is stopped`,
    stopped: 'You stopped it',
    triedAgain: 'It tried to go on and was refused',
    stop: 'Stop',
    stopWho: (name) => `Stop: ${name}`,
    allow: LET_CONTINUE.en,
    allowWho: (name) => `${LET_CONTINUE.en}: ${name}`,
    failed: 'That did not work. Wait for the local program to reconnect and try again.',
    why: 'Here you only follow along. To talk to this agent, use the program it was opened in.',
    whyStopped: 'Anything it tries in the browser is refused until you let it continue or open the agent again.',
    log: 'Agent actions',
    back: 'Back to the conversation',
    dropped: (n) => (n === 1 ? 'The oldest action is no longer in this list.' : `The ${n} oldest actions are no longer in this list.`),
    partial: 'Chrome restarted the extension halfway: earlier actions are not here.',
  },
  models: {
    model: 'Model',
    auto: 'Automatic',
    autoHint: 'Antigravity picks the model.',
    recent: 'Recent',
    groups: { gemini: 'Gemini', claude: 'Claude', orchestrator: 'Orchestrators', other: 'Other' },
    efforts: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
    effort: 'effort',
    refresh: 'Refresh list',
    refreshing: 'Fetching…',
    loading: 'Fetching the model list…',
    saved: (when) => `Could not refresh. This is the last list received${when ? `, on ${when}` : ''}.`,
    none: 'Antigravity did not return its model list, so only Automatic is available.',
    keeps: (name) => `Your choice (${name}) still applies.`,
    offline: 'Not connected to the local program.',
    gone: (name) => `The model ${name} is no longer listed. Switched back to Automatic.`,
    dismiss: 'Dismiss notice',
  },
  menu: {
    adopt: 'Add the current tab to the group',
    newTab: 'Open a new tab in the group',
    handoff: 'Open in Antigravity',
    activity: 'What the agent did',
    settings: 'Settings',
    about: 'About Levitate',
    stopAll: 'Stop everything',
  },
  safety: {
    chip: { confirm_sensitive: 'Auto', group_auto: '⚡ Turbo', confirm_all: 'Ask' },
    chipHint: {
      confirm_sensitive: 'Auto: asks only before risky things, such as passwords or payments. Click to switch to Turbo.',
      group_auto: 'Turbo: acts on the page without asking. Click to switch to Ask.',
      confirm_all: 'Ask: asks before every action. Click to switch to Auto.',
    },
  },
  settings: {
    title: 'Settings',
    close: 'Close settings',
    tabs: { general: 'General', security: 'Security', advanced: 'Advanced' },
    saved: 'Saved.',
    saveFailed: 'Could not save. Try again.',
    groupNameRefused: 'The group name cannot have *, ? or \\. The previous one was kept.',
    theme: 'Theme',
    themes: { system: 'Same as the computer', light: 'Light', dark: 'Dark' },
    themeColor: 'Theme color',
    themeColors: { signal: 'Signal', bottle: 'Bottle', plum: 'Plum' },
    textSize: 'Text size',
    textSizes: { compact: 'Compact', normal: 'Normal', large: 'Large' },
    follow: 'Follow the tab in use',
    followHint: 'Chrome shows the tab the agent is working on.',
    checkUpdates: 'Tell me when there is a new version',
    checkUpdatesHint: 'At most once a day, and when you open “About”, the program asks GitHub for the latest version. The request carries nothing about you, but GitHub sees your IP address.',
    group: 'Tab group',
    groupName: 'Name',
    groupColor: 'Color',
    colors: { blue: 'Blue', cyan: 'Cyan', green: 'Green', purple: 'Purple', pink: 'Pink', orange: 'Orange', yellow: 'Yellow', red: 'Red', grey: 'Grey' },
    maxTabs: 'Most tabs (1 to 15)',
    backup: 'Backup',
    backupHint: 'Conversations and settings in one file. The pairing key and the port stay out.',
    exportButton: 'Export',
    importButton: 'Import',
    exported: 'File saved to your downloads folder.',
    exportFailed: 'Could not export.',
    importNotOurs: 'This file is not a Levitate export.',
    importOtherVersion: 'This file comes from another version of Levitate. Update the extension.',
    importTooBig: 'This file is too large to be a Levitate export.',
    importFailed: 'Could not import.',
    imported: (n) => (n === 0 ? 'No conversations came in.' : n === 1 ? '1 conversation came in.' : `${n} conversations came in.`),
    importedSettings: (names) => `Settings applied: ${names}.`,
    refusedSessions: (n) =>
      n === 1 ? '1 conversation was left out: it is already here, is incomplete or goes over the limit of 30.' : `${n} conversations were left out: they are already here, are incomplete or go over the limit of 30.`,
    refusedSettings: (names) => `Not applied, because they would weaken protection: ${names}. Change them by hand if you want.`,
    names: {
      safetyMode: 'approval mode', useSandbox: 'isolated mode', groupTitle: 'group name', groupColor: 'group color',
      theme: 'theme', themeColor: 'theme color', textSize: 'text size', maxGroupTabs: 'most tabs', selectedModel: 'model', blockedDomains: 'blocked sites',
      followActiveTab: 'follow the tab', checkUpdates: 'new version notice',
    },
    mode: 'When the agent asks before acting',
    modes: {
      confirm_sensitive: ['Auto (recommended)', 'Asks before typing a password, paying, buying, transferring or deleting. It goes by the words on the page, so sending a message goes through without asking.'],
      confirm_all: ['Always ask', 'Asks before every action on the page. Reading the text and looking at the screen still go without asking.'],
      group_auto: ['Turbo', 'Does everything on the page without asking, including typing passwords and clicking “Pay” or “Delete”.'],
    },
    turboLimits: 'Even in Turbo, the agent does not leave the tab group, does not open blocked sites, does not touch sensitive files, and asks before sending a program or a compressed file.',
    turboPersist: 'Keep Turbo on after Chrome closes',
    grant: '15-minute approval',
    grantNone: 'None active. You grant it from an approval request.',
    grantLeft: (time) => `Active: ${time} left.`,
    grantEnd: 'End now',
    blocked: 'Blocked sites',
    blockedHint: 'One address per line. The agent does not open or use these sites.',
    blockedPlaceholder: 'mybank.com',
    sandbox: 'Isolated mode for the agent (recommended)',
    sandboxHint: 'Starts the panel agent with Antigravity’s restrictions (--sandbox).',
    connectionHint: 'Levitate usually fills this in by itself. Change it only if the connection does not work.',
    token: 'Pairing key (token)',
    tokenPlaceholder: 'Paste the key here',
    tokenCommand: 'To see the key, run this in the Levitate folder:',
    show: 'Show',
    hide: 'Hide',
    port: 'Port',
    extensionId: 'Extension ID',
    reconnect: 'Save and reconnect',
    reconnecting: 'Saved. Reconnecting…',
  },
  common: {
    copy: 'Copy',
    copied: 'Copied',
    copyFailed: 'Could not copy. Select the text and copy it.',
    failed: 'That did not work. Try again.',
  },
  setup: {
    title: 'Almost ready',
    lost: 'The connection dropped',
    versions: 'Version change',
    server: 'Local program',
    extension: 'Extension',
    agent: 'Agent',
    states: {
      server: {
        running: 'The Levitate program is running on this computer.',
        starting: 'Starting the Levitate program…',
        stopped: 'The Levitate program is not running.',
        port_busy: 'Another program is taking Levitate’s place on this computer.',
        outdated: 'The program and the extension are different versions.',
        updating: 'Switching the Levitate version…',
        unknown: 'Not sure yet whether the Levitate program is running.',
      },
      extension: {
        connected: 'The extension is connected to the program.',
        connecting: 'Connecting the extension to the program…',
        disconnected: 'The extension has not connected to the program yet.',
        no_token: 'The key that connects the extension to the program is missing.',
        refused: 'The program refused the key stored in the extension.',
      },
      agent: {
        found: 'Antigravity (agy) is installed.',
        missing: 'Antigravity (agy) was not found on this computer.',
        unknown: 'Antigravity gets checked once the program is running.',
      },
    },
    otherProfile: 'Another Chrome profile with Levitate took over the connection.',
    start: 'Start the program',
    retry: 'Try again',
    openSettings: 'Open settings',
    install: 'Open the Levitate folder in a terminal and run:',
    update: 'To update, run this in the Levitate folder:',
    reload: 'Reload the extension',
    reloadHint: 'The panel closes. Click the Levitate icon to open it again.',
    restart: 'Restart the program',
    serverWorking: 'The agent is working. Wait for it to finish before restarting.',
    diagnose: 'To find out what it is, run this in the Levitate folder:',
    installAgent: 'Install Antigravity, then check in a terminal:',
    ok: ['ready', 'wait', 'needs you'],
  },
  examples: {
    title: 'Try asking',
    list: [
      'Summarize the page in this tab',
      'Find the cheapest headphones in this store',
      'Fill in this form with sample data and stop before sending',
    ],
  },
  approval: {
    title: 'Approve this action?',
    by: (name) => `Asked by: ${name}`,
    wants: (site) => (site ? `On ${site}, the agent wants to:` : 'The agent wants to:'),
    on: (site) => ` on ${site}`,
    act: {
      click: (t) => (t ? ['Click ', t] : ['Click something']),
      fill: (t) => (t ? ['Fill in the field ', t] : ['Fill in a field']),
      password: (t) => (t ? ['Type a password into ', t] : ['Type a password']),
      choose: (t) => (t ? ['Choose an option in ', t] : ['Choose an option']),
      check: (t) => (t ? ['Check ', t] : ['Check an option']),
      uncheck: (t) => (t ? ['Uncheck ', t] : ['Uncheck an option']),
      key: (key) => [key ? `Press the ${key} key` : 'Type on the keyboard'],
      keyOn: (key, target) => [`Press the ${key} key in `, target],
      open: (site) => [site ? `Open ${site}` : 'Open a blank tab'],
      close: (t, n) => (n > 1 ? [`Close ${n} tabs`] : t ? ['Close the tab ', t] : ['Close a tab']),
      tab: (t) => (t ? ['Switch to the tab ', t] : ['Switch to another tab']),
      upload: (files, more) =>
        files.length === 0 ? ['Send a file'] : ['Send from your computer: ', ...files.flatMap((f, i) => (i > 0 ? [', ', f] : [f])), ...(more === 0 ? [] : [more === 1 ? ' and 1 more file' : ` and ${more} more files`])],
      scroll: () => ['Scroll the page'],
      network: () => ['Read the data the site receives behind the screen'],
      other: (t) => (t ? ['Act on ', t] : ['Do something on the page']),
    },
    why: {
      password: 'Passwords always need your approval.',
      sensitive_field: 'The field seems to hold sensitive data.',
      confirmation: 'Checking this confirms something important.',
      high_impact: 'This may pay, buy, transfer, delete or close something.',
      file: 'The file is not a common document. It may be a program or an archive.',
      ask_all: 'You asked to be asked before every action.',
      frame: 'The action lands in an area from another site that cannot be inspected.',
      other: 'This action needs your approval.',
    },
    place: (t) => ['Page text around it: ', t],
    trigger: (t) => ['Why you are being asked: ', t],
    oddFiles: (n) => (n === 1 ? 'The first one is not a common document.' : `The first ${n} are not common documents.`),
    frameFrom: (t) => ['The area was opened from ', t],
    frameUnknown: 'There is no way to know the address of the area.',
    frameWarning: 'It may be showing another page now and cannot be inspected. Your approval covers every step of this request inside it, until it loads another page.',
    hidden: (n) => (n === 1 ? 'And 1 more step of this same request.' : `And ${n} more steps of this same request.`),
    waiting: (n) => (n === 1 ? '1 more request is waiting.' : `${n} more requests are waiting.`),
    fromPage: 'Highlighted text in quotes is copied from the page, not written by Levitate.',
    timeout: 'With no answer in 2 minutes, nothing is done.',
    approve: 'Approve',
    grant: 'Approve all for 15 min',
    grantHint: 'Approves this and every action in this conversation for 15 minutes. The approval mode does not change.',
    grantHintAgent: (name) => `Approves this and every action in this session for 15 minutes: ${name}. The approval mode does not change.`,
    deny: 'Don’t approve',
  },
  activity: {
    title: 'What the agent did',
    close: 'Close the action log',
    clear: 'Clear',
    empty: 'Nothing yet. Every browser action the agent takes shows up here.',
    status: { ok: 'Done', error: 'Failed', denied: 'Not approved', running: 'In progress', pending_approval: 'Waiting for you' },
    from: { sidepanel: 'From the panel', mcp: 'From an external agent' },
    details: 'Technical details',
    batch: (n, site) => `${n} actions on ${site ?? 'the page'}`,
  },
  about: {
    title: 'About Levitate',
    close: 'Close',
    version: (v) => `Version ${v}`,
    vibe: 'This project was entirely vibecoded, with love, with Claude and Gemini (Claude Code and Antigravity), its main contributors.',
    unofficial: 'Unofficial project, not affiliated with Google or Anthropic. No independent security audit and no warranty.',
    warnings: 'Warnings and precautions',
    repository: 'Code on GitHub',
  },
  update: {
    available: (v) => `Version ${v} is available`,
    see: 'See what changed',
    details: 'See details',
    menu: (v) => `Update to ${v}`,
    install: (v) => `Update to ${v}`,
    hint: 'The panel closes and Levitate is back in a few seconds. Then click its icon to open it again. Your conversations and settings stay.',
    permissions: (names) => `This version uses Chrome permissions the current one does not: ${names}.`,
    latest: 'You have the newest version.',
    check: 'Look for a new version',
    checked: (when) => `Last checked: ${when}.`,
    clone: 'This copy was built from the source code. To update, run these in its folder, in this order:',
    cloneAfter: 'Then reload the extension in chrome://extensions and restart Antigravity or Claude Code.',
    cancel: 'Cancel',
    follow: 'Follow',
    phases: {
      checking: 'Looking for a new version…',
      downloading: 'Downloading the new version…',
      verifying: 'Checking what was downloaded…',
      waiting: 'All set. Waiting for the agent to finish before switching…',
      applying: 'Replacing the files…',
      restarting: 'Restarting Levitate…',
    },
    back: (v) => `Go back to ${v}`,
    backHint: 'Uses the copy kept on this computer, without internet. Your conversations and settings stay.',
    updated: (v) => `Levitate was updated to version ${v}.`,
    rolledBack: (v) => `You went back to version ${v}.`,
    failed: 'Could not switch versions.',
    seeWhy: 'See why',
    stays: (v) => `You are still on version ${v}.`,
    dismiss: 'Dismiss this notice',
    errors: {
      offline: 'Could not reach GitHub. Check your internet and try again.',
      server: 'GitHub did not deliver the new version. Try again later.',
      too_slow: 'The download stopped halfway. Check your internet and try again.',
      signature: 'The new version does not carry the Levitate signature. To be safe, it was not installed.',
      damaged: 'The file for the new version is not the expected one. To be safe, it was not installed.',
      not_newer: 'You already have this version or a newer one.',
      nothing: 'There is no version to install. Look again.',
      busy: 'The agent is still working. Wait for it to finish and try again.',
      disk: 'Not enough disk space. Free some up and try again.',
      in_use: 'Another program is using the Levitate files. Close it or restart the computer, then try again.',
      node: 'The new version needs a newer Node.js. Update Node.js and try again.',
      self_check: 'The new version did not work on this computer, so it was not installed.',
      server_did_not_start: 'The other version did not start, and the one you had is back.',
      extension_did_not_return: 'The new version’s extension did not open in time, and the previous one is back.',
      unknown: 'Something went wrong halfway through.',
    },
  },

  handoff: {
    title: 'Open in Antigravity',
    empty: 'Send at least one message in this conversation first.',
    ask: 'Open this conversation in Antigravity?',
    detail: (title, n) => `${title} (${n === 1 ? '1 message' : `${n} messages`})`,
    note: 'Creates a conversation in Antigravity and brings its window forward.',
    open: 'Open',
    sending: 'Sending…',
    copyPrompt: 'Copy the summary',
    cancel: 'Cancel',
    close: 'Close',
    sent: 'Conversation sent to Antigravity',
    unavailable: 'Antigravity is not available',
    notConnected: 'Not connected to the local program.',
  },
};

/** Portuguese for any variant of it; English for the rest. */
export function textsFor(language: string | undefined): Texts {
  return /^pt\b/i.test(language ?? '') ? pt : en;
}

export const texts: Texts = textsFor(
  (globalThis as { chrome?: typeof chrome }).chrome?.i18n?.getUILanguage?.() ?? globalThis.navigator?.language
);
