import type { AgentLabel, BrowserToolName, SensitivityContext } from '@agy-chrome/shared';
import type { ExtensionSettings } from '../shared/storage.js';
import type { PendingApproval } from '../shared/ui-messages.js';
import { approvalReason, ConversationGrants } from './approval-policy.js';
import { describeApproval, type ApprovalStepInput } from './approval-view.js';

interface PendingApprovalEntry {
  request: PendingApproval;
  /** Conversation that made the request; comes from the request itself, never from the panel message. */
  scope?: string;
  /** Call that made the request. */
  call?: object;
  resolve: (outcome: 'approved' | 'denied' | 'timeout') => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ApprovalOutcome {
  approved: boolean;
  /** The person was asked: time passed, and the target must be checked again. */
  asked: boolean;
  timedOut?: boolean;
  reason?: string;
}

const APPROVAL_TIMEOUT_MS = 120_000;

export class SafetyGate {
  private readonly pending = new Map<string, PendingApprovalEntry>();
  private readonly grants = new ConversationGrants();
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  getPendingRequests(): PendingApproval[] {
    return Array.from(this.pending.values()).map((entry) => entry.request);
  }

  /** Turbo, or this conversation's temporary grant: not worth inspecting the page. */
  skipsPageInspection(settings: ExtensionSettings, scope: string | undefined): boolean {
    return settings.safetyMode === 'group_auto' || this.grants.isActive(scope);
  }

  private syncBadge(): void {
    const count = this.pending.size;
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' }).catch(() => {});
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' }).catch(() => {});
    }
  }

  async checkAndAwaitApproval(params: {
    tool: BrowserToolName;
    args: Record<string, unknown>;
    summary: string;
    settings: ExtensionSettings;
    tabId?: number;
    tabUrl?: string;
    tabTitle?: string;
    context?: SensitivityContext;
    scope?: string;
    call?: object;
    /** Outside agent making the request. */
    agent?: AgentLabel;
    timeoutMs?: number;
    onAsk?: () => void;
    /** Only for display: see `describeApproval`. */
    steps?: ApprovalStepInput[];
    hidden?: number;
    clean?: (text: string) => string;
  }): Promise<ApprovalOutcome> {
    const { tool, args, summary, settings, tabId, tabUrl, tabTitle, context, scope } = params;
    const reason = approvalReason({
      tool,
      args,
      context,
      mode: settings.safetyMode,
      granted: this.grants.isActive(scope),
    });
    if (reason === null) return { approved: true, asked: false };

    const timeoutMs = Math.min(APPROVAL_TIMEOUT_MS, params.timeoutMs ?? APPROVAL_TIMEOUT_MS);
    if (timeoutMs <= 0) return { approved: false, asked: false, timedOut: true, reason };

    const requestId = crypto.randomUUID();
    const request: PendingApproval = {
      requestId,
      tool,
      summary,
      reason,
      tabId,
      tabUrl,
      tabTitle,
      createdAt: new Date().toISOString(),
      canGrantConversation: Boolean(scope),
      ...(params.agent ? { agent: params.agent } : {}),
      view: describeApproval({
        tool,
        args,
        tabUrl,
        tabTitle,
        context,
        steps: params.steps,
        hidden: params.hidden,
        reason,
        clean: params.clean,
      }),
    };

    params.onAsk?.();
    const outcome = await new Promise<'approved' | 'denied' | 'timeout'>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.syncBadge();
        this.onChange();
        resolve('timeout');
      }, timeoutMs);

      this.pending.set(requestId, { request, scope, call: params.call, resolve, timer });
      this.syncBadge();
      this.onChange();
    });

    return outcome === 'approved'
      ? { approved: true, asked: true }
      : { approved: false, asked: true, timedOut: outcome === 'timeout', reason };
  }

  resolveApproval(requestId: string, approved: boolean, grantConversation = false): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    if (approved && grantConversation && entry.scope) this.grants.grant(entry.scope);
    this.syncBadge();
    this.onChange();
    entry.resolve(approved ? 'approved' : 'denied');
    return true;
  }

  /** The person changed the security mode or stopped everything: the temporary grant ends. */
  clearGrants(): void {
    this.grants.clear();
  }

  grantUntil(): number | undefined {
    return this.grants.until();
  }

  /** The person ended the grant through the settings. */
  endGrants(): void {
    this.grants.clear();
    this.onChange();
  }

  denyAllPending(): void {
    this.clearGrants();
    this.denyPending(() => true);
  }

  /** The person stopped a conversation: what it had requested cannot be approved afterwards. */
  denyConversation(sessionId: string): void {
    this.denyPending((entry) => entry.scope?.endsWith(`|${sessionId}`) === true);
  }

  /** The call has already answered: its request leaves the screen and can no longer be approved. */
  withdraw(call: object): void {
    this.denyPending((entry) => entry.call === call);
  }

  /** The person stopped an outside agent: if they let it come back, it asks again. */
  revokeConversation(sessionId: string): void {
    this.grants.revoke(`|${sessionId}`);
  }

  private denyPending(matches: (entry: PendingApprovalEntry) => boolean): void {
    for (const [id, entry] of [...this.pending]) {
      if (!matches(entry)) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve('denied');
    }
    this.syncBadge();
    this.onChange();
  }
}
