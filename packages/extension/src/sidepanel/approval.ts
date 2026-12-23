/**
 * Approval card: the site, the action and the target in one sentence. Text copied from the page always goes
 * in its own element, highlighted and isolated, so it can never pass for Levitate text.
 */
import { texts, type Sentence } from '../shared/texts.js';
import type { ApprovalStepView, PendingApproval } from '../shared/ui-messages.js';
import { button, careful, el, sendToBg } from './dom.js';

/** Sentence in pieces: the `page` ones become an isolated quotation. */
function sentence(node: HTMLElement, parts: Sentence): HTMLElement {
  for (const part of parts) {
    if (typeof part === 'string') node.append(part);
    else {
      const quote = el('q', 'page-text');
      quote.append(el('bdi', '', part.page));
      node.append(quote);
    }
  }
  return node;
}

function actionOf(step: ApprovalStepView): Sentence {
  const act = texts.approval.act;
  const target = step.target ? { page: step.target } : null;
  switch (step.act) {
    case 'key':
      if (!target) return act.key(step.key);
      // Enter in a field may submit the form: the card says the key, not just "fill".
      return step.key ? act.keyOn(step.key, target) : act.fill(target);
    case 'open':
      return act.open(step.site);
    case 'close':
      return act.close(target, step.count ?? 1);
    case 'upload':
      return act.upload((step.files ?? []).map((page) => ({ page })), step.moreFiles ?? 0);
    case 'scroll':
      return act.scroll();
    case 'network':
      return act.network();
    default:
      return act[step.act](target);
  }
}

/** The step's sentence and, below, what the person needs to know about it. */
function stepNodes(step: ApprovalStepView, site: string | undefined): HTMLElement[] {
  const t = texts.approval;
  const what = sentence(el('p', 'approval-what'), actionOf(step));
  if (site && step.act !== 'open') what.append(t.on(site));
  const notes: HTMLElement[] = [];
  if (step.oddFiles) notes.push(el('p', 'approval-note strong', t.oddFiles(step.oddFiles)));
  if (step.trigger) notes.push(sentence(el('p', 'approval-note strong'), t.trigger({ page: step.trigger })));
  if (step.frame) {
    const from = step.place ? sentence(el('p', 'approval-note'), t.frameFrom({ page: step.place })) : el('p', 'approval-note', t.frameUnknown);
    notes.push(from, el('p', 'approval-note strong', t.frameWarning));
  } else if (step.place) {
    notes.push(sentence(el('p', 'approval-note'), t.place({ page: step.place })));
  }
  return [what, ...notes];
}

export function createApproval(banner: HTMLElement, onNewRequest: () => boolean) {
  /** The state arrives on each action, and rebuilding the card would take focus from the buttons. */
  let shown = '';
  const waiting = el('p', 'approval-reason');

  let card: HTMLElement | null = null;

  return function render(requests: PendingApproval[]): void {
    const request = requests[0];
    waiting.textContent = requests.length > 1 ? texts.approval.waiting(requests.length - 1) : '';
    waiting.classList.toggle('hidden', requests.length < 2);
    if ((request?.requestId ?? '') === shown) return;
    shown = request?.requestId ?? '';
    banner.replaceChildren();
    banner.classList.toggle('hidden', !request);
    if (!request) return;
    const t = texts.approval;
    const body = el('div', 'approval-body');
    body.tabIndex = 0;
    card = body;
    const view = request.view;
    const asker = request.agent && texts.agents.name(request.agent);
    if (asker) body.append(el('p', 'approval-by', t.by(asker)));
    if (!view) body.append(el('p', 'approval-what', request.summary));
    else if (view.steps.length === 1 && view.hidden === 0) {
      body.append(...stepNodes(view.steps[0]!, view.site));
    } else {
      const list = el('ol', 'approval-steps');
      for (const step of view.steps) {
        const item = el('li');
        item.append(...stepNodes(step, undefined));
        list.append(item);
      }
      body.append(el('p', 'approval-reason', t.wants(view.site)), list);
      if (view.hidden > 0) body.append(el('p', 'approval-reason', t.hidden(view.hidden)));
    }
    const why = view?.why ?? 'other';
    // Routine reasons stay as small text; the others are a warning and look like one.
    const routine = why === 'ask_all' || why === 'other';
    body.append(el('p', `approval-reason approval-why${routine ? '' : ' risk'}`, t.why[why]));
    if (body.querySelector('.page-text')) body.append(el('p', 'approval-reason', t.fromPage));
    body.append(el('p', 'approval-reason', t.timeout), waiting);

    const decide = (approved: boolean, grant?: 'conversation') => () =>
      void sendToBg({ type: 'ui:approval_decision', requestId: request.requestId, approved, ...(grant ? { grant } : {}) });
    const actions = el('div', 'approval-actions');
    const approve = button('btn btn-approve btn-xs', t.approve, decide(true));
    // Deny sits next to approve; the larger grant comes after and is the one that wraps to the next line.
    const deny = button('btn btn-danger btn-xs', t.deny, decide(false));
    const grant = button('btn btn-turbo btn-xs', t.grant, decide(true, 'conversation'));
    grant.title = asker ? t.grantHintAgent(asker) : t.grantHint;
    actions.append(approve, deny, ...(request.canGrantConversation ? [grant] : []));
    banner.append(el('h2', 'approval-title', t.title), body, actions);
    // The next card takes the place of this one, under the same pointer.
    for (const node of [approve, grant]) careful(node)(shown, 'wait');
    careful(deny)(shown, 'now');
    // If a drawer was closed to show the request, focus goes to the text, never to "Approve".
    if (onNewRequest()) card?.focus();
  };
}
