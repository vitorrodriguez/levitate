import {
  classifyActionSensitivity,
  findNonDocumentFile,
  type BrowserToolName,
  type SafetyMode,
  type SensitivityContext,
} from '@agy-chrome/shared';

/**
 * What each tool is for the approval rules.
 * - `read`: reads, waits or lists; does not change the page.
 * - `page_action`: action on the page or on the group's tabs.
 *
 * The list is closed: Turbo only allows what is here. A new tool without classification does not compile,
 * and at runtime asks for approval in every mode.
 */
const TOOL_KIND: Record<BrowserToolName, 'read' | 'page_action'> = {
  chrome_group_status: 'read',
  chrome_list_group_tabs: 'read',
  chrome_snapshot: 'read',
  chrome_read_page: 'read',
  chrome_dom_query: 'read',
  chrome_screenshot: 'read',
  chrome_wait: 'read',
  chrome_network_json: 'read',
  chrome_open_tab: 'page_action',
  chrome_select_tab: 'page_action',
  chrome_close_tab: 'page_action',
  chrome_navigate: 'page_action',
  chrome_click: 'page_action',
  chrome_type: 'page_action',
  chrome_press_key: 'page_action',
  chrome_scroll: 'page_action',
  chrome_dom_action: 'page_action',
  chrome_upload_file: 'page_action',
};

export interface ApprovalQuestion {
  tool: string;
  args: Record<string, unknown>;
  context?: SensitivityContext;
  mode: SafetyMode;
  /** The person allowed everything in this conversation for a few minutes. */
  granted?: boolean;
}

/** Only network responses are a read the person wants to confirm in "always ask". */
function isNetworkRead(tool: string, args: Record<string, unknown>): boolean {
  return tool === 'chrome_network_json' && args.action !== 'stop' && args.action !== 'clear';
}

/**
 * Reason to ask for approval, or null when it may proceed.
 *
 * Turbo and the temporary grant waive approval of page actions, and nothing else. Blocked domain, tab
 * outside the group and sensitive path are blocked earlier, in any mode.
 */
export function approvalReason(q: ApprovalQuestion): string | null {
  const kind = Object.hasOwn(TOOL_KIND, q.tool) ? TOOL_KIND[q.tool as BrowserToolName] : undefined;
  if (kind === undefined) return `Tool "${q.tool}" is not in the list of known browser actions.`;

  if (q.mode === 'group_auto' || q.granted) {
    if (q.tool !== 'chrome_upload_file') return null;
    const file = findNonDocumentFile(q.context?.fileNames ?? [''], true);
    return file === undefined
      ? null
      : `Uploading non-document file "${file}" requires approval even in Turbo.`;
  }

  if (q.mode === 'confirm_all') {
    return kind === 'page_action' || isNetworkRead(q.tool, q.args)
      ? 'Safety mode is set to Confirm All mutating actions.'
      : null;
  }

  const sensitivity = classifyActionSensitivity(q.tool, q.args, q.context);
  return sensitivity.sensitive
    ? sensitivity.reason || 'Sensitive action requires user approval.'
    : null;
}

/**
 * "Approve all in this conversation for 15 minutes". Lives only in the service worker's memory and never
 * changes the saved security mode.
 */
export class ConversationGrants {
  static readonly DURATION_MS = 15 * 60_000;
  private readonly expiresAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  grant(scope: string): void {
    this.expiresAt.set(scope, this.now() + ConversationGrants.DURATION_MS);
  }

  isActive(scope: string | undefined): boolean {
    if (!scope) return false;
    const until = this.expiresAt.get(scope);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.expiresAt.delete(scope);
    return false;
  }

  revoke(ending: string): void {
    for (const scope of [...this.expiresAt.keys()]) if (scope.endsWith(ending)) this.expiresAt.delete(scope);
  }

  /** End of the longest-lasting grant, if any still holds. */
  until(): number | undefined {
    const last = Math.max(0, ...this.expiresAt.values());
    return last > this.now() ? last : undefined;
  }

  clear(): void {
    this.expiresAt.clear();
  }
}
