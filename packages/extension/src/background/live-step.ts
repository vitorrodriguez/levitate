import {
  describeToolCall,
  stepHost,
  type ActionStep,
  type StepKind,
  type StepPart,
  type StepState,
  type TypedValues,
} from '@agy-chrome/shared';

/** What the batch has already done: the part of the results that matters to whoever shows it. */
export interface PartResult {
  index: number;
  ok: boolean;
  label?: string;
  error?: string;
}

/** How the call pointed at the target. When the page gives it no name, the label comes back being this. */
export interface TargetLocator {
  ref?: string;
  selector?: string;
  textMatch?: string;
}

const NOT_A_NAME =
  /^(?:focused element|field|target|wait|\(-?\d+, -?\d+\)(?: ->.*)?|a|button|div|form|img|input|label|li|p|section|select|span|svg|td|textarea)$/;

/** Name given by the page, not a selector, reference, tag or coordinate. */
function pageName(label: string | undefined, locator: TargetLocator): string | undefined {
  return !label || label === locator.selector || label === locator.ref || NOT_A_NAME.test(label)
    ? undefined
    : label;
}

function outcome(ok: boolean, error: string | undefined): StepState {
  if (ok) return 'done';
  if (/^APPROVAL_DENIED|^Action (?:denied|not approved)/.test(error ?? '')) return 'denied';
  return error?.startsWith('STOPPED') ? 'stopped' : 'error';
}

/**
 * Name of a `d*` reference from the lines the agent has already read from the page, without going to it
 * again. The header says which column holds the label; the value column is never read.
 */
export function refName(lines: readonly string[], ref: string): string | undefined {
  let column = 2;
  for (const line of lines) {
    if (line.startsWith('[')) {
      column = 2;
      continue;
    }
    const cells = line.split(' | ');
    if (cells[1] === 'ref') column = cells.indexOf('label');
    else if (cells[1] === ref) return cells[column];
  }
  return undefined;
}

/**
 * The progress of a call, reported by whoever runs it. Each change is notified right away, without waiting
 * and without going to the page.
 */
export class LiveStep {
  private step: ActionStep;
  private readonly startedAt = Date.now();
  /** What is left of a cancelled call must not bring its step back. */
  private ended = false;

  constructor(
    id: string,
    tool: string,
    args: Record<string, unknown>,
    private readonly typed: TypedValues,
    private readonly nameOf: (ref: string) => string | undefined,
    private readonly emit: (step: ActionStep) => void
  ) {
    const locators = (Array.isArray(args.actions) ? args.actions : [args]) as TargetLocator[];
    const plan = describeToolCall(tool, args, typed);
    const named = <T extends StepPart>(part: T, locator: TargetLocator | undefined): T => {
      if (part.target || !/^(?:click|fill|choose|check|uncheck|focus|scroll)$/.test(part.kind) || !locator?.ref) return part;
      const target = typed.clean(nameOf(locator.ref));
      return target ? { ...part, target } : part;
    };
    this.step = {
      ...named(plan, locators[0]),
      ...(plan.parts ? { parts: plan.parts.map((part, i) => named(part, locators[i])) } : {}),
      id,
      state: 'active',
    };
    this.changed({});
  }

  /** Type of the current action; in a batch, `other`: it changes too fast to say. */
  get kind(): StepKind {
    return this.step.parts ? 'other' : this.step.kind;
  }

  /** The step as it is, for the action log. */
  get value(): ActionStep {
    return this.step;
  }

  private changed(patch: Partial<ActionStep>): void {
    if (this.ended) return;
    this.step = { ...this.step, ...patch };
    this.emit(this.step);
  }

  /**
   * Where the action happens. Only for an outside agent: the panel does not show the tab and site of each
   * of its steps.
   */
  at(tabId: number, url: string | undefined): void {
    const host = this.step.host ?? stepHost(url);
    if (this.step.tabId !== tabId || this.step.host !== host) this.changed({ tabId, ...(host ? { host } : {}) });
  }

  waiting(on: boolean): void {
    const state = on ? 'waiting' : 'active';
    if (this.step.state !== state) this.changed({ state });
  }

  /** The page said what the target is called. */
  named(label: string | undefined, locator: TargetLocator): void {
    const target = this.typed.clean(pageName(label, locator));
    if (target && target !== this.step.target) this.changed({ target });
  }

  /** The batch reached part `index`, counting from 0. Repeating the same part changes nothing. */
  part(index: number, results: readonly PartResult[], locators: readonly TargetLocator[]): void {
    const parts = this.withResults(results, locators);
    if (!parts?.[index] || (this.step.index === index + 1 && parts[index].state)) return;
    parts[index] = { ...parts[index], state: 'active' };
    const { kind, target } = parts[index];
    this.changed({ parts, index: index + 1, kind, target });
  }

  private withResults(results: readonly PartResult[], locators: readonly TargetLocator[]): StepPart[] | undefined {
    if (!this.step.parts) {
      const only = results.at(-1);
      if (only) this.named(only.label, locators[only.index] ?? {});
      return undefined;
    }
    const parts = [...this.step.parts];
    for (const { index, ok, label, error } of results) {
      const part = parts[index];
      if (!part) continue;
      const target = /^(?:wait|download|key|read)$/.test(part.kind)
        ? undefined
        : this.typed.clean(pageName(label, locators[index] ?? {}));
      parts[index] = { ...part, ...(target ? { target } : {}), state: outcome(ok, error) };
    }
    return parts;
  }

  /** Final result of the batch, with the names the page gave. */
  results(results: readonly PartResult[], locators: readonly TargetLocator[]): void {
    const parts = this.withResults(results, locators);
    if (parts) this.step = { ...this.step, parts };
  }

  end(ok: boolean, error: string | undefined): void {
    const state = outcome(ok, error);
    this.changed({
      state,
      ms: Date.now() - this.startedAt,
      ...(this.step.parts
        ? { parts: this.step.parts.map((p) => (p.state === 'active' || p.state === 'waiting' ? { ...p, state } : p)) }
        : {}),
    });
    this.ended = true;
  }
}
