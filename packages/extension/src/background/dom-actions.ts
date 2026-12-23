import type { DomActionStep, ToolTelemetry } from '@agy-chrome/shared';
import type { TargetInfo } from '../page/target.js';
import { texts } from '../shared/texts.js';
import { domActionKind } from '@agy-chrome/shared';
import {
  ActionRefused,
  dateFieldPlan,
  nextCalendarStep,
  readDateField,
  STOPPED,
  takeBlocked,
  type ActionGuard,
} from './action-guard.js';
import { getTabCdpLifecycle, type AxBackendEntry, type HiddenOption } from './debugger.js';
import { waitForDownload } from './download-tracker.js';
import { fromPage, PageText } from './egress.js';
import { getTabNetworkState, ignoreLongOpenRequests } from './network-tracker.js';
import { runWithGuard, type GuardedWindow } from './page-guard.js';
import { assertTabInManagedGroup } from './tab-group.js';

export interface SnapshotElement {
  ref: string;
  tag: string;
  role: string;
  label: string;
  type?: string;
  valuePreview?: string;
  x: number;
  y: number;
}

export interface SnapshotResult {
  url: string;
  title: string;
  elements: SnapshotElement[];
  excerpt: string;
  structureHint?: string;
}

export interface ResolvedElementInfo {
  target?: TargetInfo;
  found: boolean;
  error?: string;
  x?: number;
  y?: number;
  tagName?: string;
  label?: string;
  isPassword?: boolean;
}

export interface ReadPageOptions {
  maxChars?: number;
  selector?: string;
  filterText?: string;
  offset?: number;
}

export interface ReadPageResult {
  url: string;
  title: string;
  totalChars: number;
  returnedChars: number;
  offset: number;
  truncated: boolean;
  nextOffset: number;
  content: PageText;
}

export interface DomQueryOptions {
  mode?: 'auto' | 'elements' | 'tables' | 'lists' | 'inputs' | 'page_state' | 'ax_tree' | 'find';
  selector?: string;
  containsText?: string;
  excludeText?: string;
  fields?: Record<string, string>;
  includeRefs?: boolean;
  limit?: number;
  offset?: number;
  maxItemChars?: number;
}

export interface UploadTargetInfo {
  found: boolean;
  error?: string;
  marker?: string;
  label?: string;
  accept?: string;
  multiple?: boolean;
  x?: number;
  y?: number;
}

export interface AttachedFileInfo {
  name: string;
  size: number;
  type: string;
}

export interface TypeTargetInfo {
  found: boolean;
  error?: string;
  marker?: string;
  label?: string;
  x?: number;
  y?: number;
}

export interface DomQueryResult {
  url: string;
  title: string;
  modeUsed: string;
  detectedSelector?: string;
  headers?: string[];
  totalScanned: number;
  totalMatched: number;
  returned: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number;
  truncatedBySize: boolean;
  payload: PageText;
  telemetry?: ToolTelemetry;
}

export interface InspectedActionTarget {
  index: number;
  found: boolean;
  action: DomActionStep['action'];
  label?: string;
  target?: TargetInfo;
}

export interface ExecutedActionStep {
  index: number;
  action: DomActionStep['action'];
  ok: boolean;
  label?: string;
  value?: unknown;
  error?: string;
}

export interface DomActionBatchResult {
  allOk: boolean;
  /** Filled when a refusal ended the batch. */
  refused?: ActionRefused['code'];
  steps: ExecutedActionStep[];
  lastCoords?: { x: number; y: number };
  cdpMs?: number;
  waitedMs?: number;
  waitEarlyCount?: number;
  waitTimeoutCount?: number;
  lastWaitReason?: 'settled' | 'no_change' | 'inflight' | 'busy' | 'mutating';
  autoMaskFallbacks?: number;
  backendFastPath?: number;
}

export async function takeSnapshot(
  tabId: number,
  maxElements = 120,
  includeText = true,
  scopeSelector?: string,
  viewportOnly = false
): Promise<SnapshotResult> {
  await assertTabInManagedGroup(tabId);
  const payload = await runWithGuard(
    tabId,
    (
      limit: number,
      grabText: boolean,
      selectorScope: string | null,
      onlyViewport: boolean
    ) => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (!guard) return 'levitate:guard-missing' as const;
      const w = window as unknown as { __agyRefs?: Map<string, Element> };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();
      for (const key of [...refs.keys()]) {
        if (key.startsWith('e')) {
          refs.delete(key);
          guard.forgetRef(key);
        }
      }
      w.__agyRefs = refs;

      const rootEl: Element | null = selectorScope
        ? document.querySelector(selectorScope)
        : document.body;
      if (selectorScope && !rootEl) {
        return {
          selectorError: `Snapshot scope selector "${selectorScope}" matched no element.`,
          url: window.location.href,
          title: document.title || 'Untitled',
          elements: [],
          rawText: '',
          structureHint: undefined,
        };
      }
      const queryRoot: ParentNode = rootEl || document;

      const isVisibleFast = (el: Element, checkViewport: boolean): boolean => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return false;
        if (checkViewport) {
          if (
            rect.bottom < 0 ||
            rect.right < 0 ||
            rect.top > window.innerHeight ||
            rect.left > window.innerWidth
          ) {
            return false;
          }
        }
        const htmlEl = el as HTMLElement & {
          checkVisibility?: (opts?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean;
        };
        if (typeof htmlEl.checkVisibility === 'function') {
          return htmlEl.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
        }
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };

      const selector = [
        'a[href]',
        'button',
        'input',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="textbox"]',
        '[role="combobox"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="tab"]',
        '[role="menuitem"]',
        '[contenteditable="true"]',
        '[tabindex]:not([tabindex="-1"])',
      ].join(',');

      const seen = new Set<Element>();
      const nodes = queryRoot.querySelectorAll(selector);
      const elements: Array<{
        ref: string;
        tag: string;
        role: string;
        label: string;
        type?: string;
        valuePreview?: string;
        x: number;
        y: number;
      }> = [];

      let counter = 0;
      for (const el of nodes) {
        if (counter >= limit) break;
        if (seen.has(el)) continue;
        seen.add(el);

        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || tag;
        const inputEl = el as HTMLInputElement;
        const inputType = tag === 'input' ? (inputEl.type || 'text').toLowerCase() : undefined;
        const isFileInput = tag === 'input' && inputType === 'file';
        if (!isFileInput && !isVisibleFast(el, onlyViewport)) continue;

        let rect = el.getBoundingClientRect();
        if (isFileInput && (rect.width <= 1 || rect.height <= 1) && el.parentElement) {
          rect = el.parentElement.getBoundingClientRect();
        }
        if (isFileInput && onlyViewport) {
          if (
            rect.bottom < 0 ||
            rect.right < 0 ||
            rect.top > window.innerHeight ||
            rect.left > window.innerWidth
          ) {
            continue;
          }
        }

        counter += 1;
        const refId = `e${counter}`;
        refs.set(refId, el);

        const cleanSnapText = (s: string): string => s.replace(/\s+/g, ' ').trim();
        const isSnapFormControl =
          (tag === 'input' && !isFileInput) ||
          tag === 'textarea' ||
          tag === 'select' ||
          tag === 'mat-select' ||
          role === 'combobox' ||
          role === 'textbox' ||
          el.getAttribute('contenteditable') === 'true';

        const ariaLabel = el.getAttribute('aria-label') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const titleAttr = el.getAttribute('title') || '';
        const innerTxt = isSnapFormControl ? '' : guard.textOf(el);
        let label = cleanSnapText(ariaLabel || placeholder || titleAttr || innerTxt);
        if (!label) {
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            const parts = labelledBy
              .split(/\s+/)
              .map((id) => {
                const refNode = document.getElementById(id);
                return refNode
                  ? cleanSnapText(guard.textOf(refNode))
                  : '';
              })
              .filter(Boolean);
            if (parts.length > 0) label = parts.join(' ');
          }
        }
        if (!label && tag === 'input' && inputEl.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`);
          if (lbl) label = cleanSnapText(guard.textOf(lbl));
        }
        if (!label) {
          const wrapLbl = el.closest('label');
          if (wrapLbl) label = cleanSnapText(guard.textOf(wrapLbl));
        }
        if (!label && isFileInput) {
          let ancestor = el.parentElement;
          for (let depth = 0; depth < 5 && ancestor; depth += 1) {
            if (ancestor.querySelectorAll('input[type="file"]').length !== 1) break;
            const heading = ancestor.querySelector('h1,h2,h3,h4,h5,h6,label,strong,b,[class*="title"],[class*="label"]');
            const txt = cleanSnapText((heading as HTMLElement | null)?.innerText || (ancestor as HTMLElement).innerText || '');
            if (txt && txt.length >= 3) {
              label = txt;
              break;
            }
            ancestor = ancestor.parentElement;
          }
        }
        if (!label && isSnapFormControl) {
          const fieldBox = el.closest(
            'mat-form-field, .mat-form-field, .mat-mdc-form-field, .MuiFormControl-root, .ant-form-item, .form-group, .field'
          );
          if (fieldBox) {
            const fieldLbl = fieldBox.querySelector(
              'mat-label, .mat-mdc-floating-label, label, .label, [class*="label"]'
            );
            if (fieldLbl && fieldLbl !== el) {
              label = cleanSnapText(guard.textOf(fieldLbl));
            }
          }
        }
        if (!label && isSnapFormControl) {
          const readLiveText = (node: Element): string => {
            if (!node.querySelector('input, select, textarea, button, option, mat-select')) {
              return cleanSnapText(guard.textOf(node));
            }
            const parts: string[] = [];
            const walk = (n: Node) => {
              if (n.nodeType === Node.TEXT_NODE) {
                const t = cleanSnapText(n.textContent || '');
                if (t) parts.push(t);
                return;
              }
              if (n.nodeType !== Node.ELEMENT_NODE) return;
              const elem = n as Element;
              if (elem.matches('input, select, textarea, button, option, mat-select, script, style')) {
                return;
              }
              for (const child of elem.childNodes) {
                walk(child);
              }
            };
            walk(node);
            return cleanSnapText(parts.join(' '));
          };
          const ctrlVal = cleanSnapText('value' in el ? String(inputEl.value || '') : '');
          const isValidCand = (cand: string): boolean =>
            Boolean(cand) &&
            cand.length <= 100 &&
            (!ctrlVal || cand.toLowerCase() !== ctrlVal.toLowerCase());
          const controlSelector =
            'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [contenteditable="true"]';
          let prev = el.previousElementSibling;
          while (prev) {
            if (!prev.matches(controlSelector) && prev.querySelectorAll(controlSelector).length === 0) {
              const cand = readLiveText(prev);
              if (isValidCand(cand)) {
                label = cand;
                break;
              }
            }
            prev = prev.previousElementSibling;
          }
          if (!label) {
            const inputName = el.getAttribute('name') || '';
            let ancestor = el.parentElement;
            for (let depth = 0; depth < 3 && ancestor; depth += 1) {
              if (ancestor === document.body || ancestor === document.documentElement) break;
              const nestedCtrls = Array.from(ancestor.querySelectorAll(controlSelector)).filter((c) =>
                isVisibleFast(c, false)
              );
              const singleControl = nestedCtrls.length <= 1;
              const singleRadioGroup =
                inputType === 'radio' &&
                Boolean(inputName) &&
                nestedCtrls.length > 1 &&
                nestedCtrls.every(
                  (c) =>
                    c.tagName.toLowerCase() === 'input' &&
                    (c.getAttribute('type') || '').toLowerCase() === 'radio' &&
                    c.getAttribute('name') === inputName
                );
              if (!singleControl && !singleRadioGroup) break;
              for (const tagEl of ancestor.querySelectorAll(
                'label, legend, p, span, strong, b, h1, h2, h3, h4, h5, h6, div'
              )) {
                if (tagEl === el || el.contains(tagEl) || tagEl.contains(el)) continue;
                if (!(el.compareDocumentPosition(tagEl) & Node.DOCUMENT_POSITION_PRECEDING)) continue;
                const cand = readLiveText(tagEl);
                if (isValidCand(cand)) {
                  label = cand;
                  break;
                }
              }
              if (!label) {
                const cand = readLiveText(ancestor);
                if (isValidCand(cand)) label = cand;
              }
              if (label) break;
              ancestor = ancestor.parentElement;
            }
          }
        }
        if (label.length > 80) label = `${label.slice(0, 77)}...`;
        guard.rememberRef(refId, el);

        let valuePreview: string | undefined;
        if (isFileInput && inputEl.files && inputEl.files.length > 0) {
          const names = Array.from(inputEl.files).map((f) => f.name).join(', ');
          valuePreview = names.length > 40 ? `${names.slice(0, 37)}...` : names;
        } else if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          const val = guard.valueOf(el);
          if (val) valuePreview = val.length > 40 ? `${val.slice(0, 37)}...` : val;
        }

        elements.push({
          ref: refId,
          tag,
          role,
          label,
          type: inputType,
          valuePreview,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        });
      }

      const textRoot = (rootEl as HTMLElement | null) || document.body;
      const rawText = grabText
        ? (textRoot ? guard.textOf(textRoot) : '').replace(/\n{3,}/g, '\n\n').slice(0, 3000)
        : '';

      // Detect structured tables or repeated lists so the model knows when to prefer chrome_dom_query
      let tableCount = 0;
      const tableEls = queryRoot.querySelectorAll('table, [role="table"], [role="grid"]');
      for (const tbl of tableEls) {
        if (!isVisibleFast(tbl, false)) continue;
        if (tbl.querySelectorAll('tr, [role="row"]').length >= 2) {
          tableCount += 1;
        }
      }

      let bestListHint = '';
      let bestListCount = 0;
      let bestListScore = 0;
      const containers = queryRoot.querySelectorAll('div, ul, ol, section, tbody, main');
      let scannedContainers = 0;
      for (const container of containers) {
        if (scannedContainers >= 200) break;
        scannedContainers += 1;
        if (container.closest('nav, header, footer') && container !== rootEl) continue;
        if (container.children.length < 4) continue;

        const groups = new Map<string, { els: Element[]; textSum: number }>();
        for (const child of container.children) {
          const cTag = child.tagName.toLowerCase();
          if (cTag === 'script' || cTag === 'style' || cTag === 'template') continue;
          if (!isVisibleFast(child, false)) continue;
          const tLen = ((child as HTMLElement).innerText || '').trim().length;
          if (tLen < 15 || tLen > 2500) continue;
          const firstClass = Array.from(child.classList).find((c) =>
            /^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(c)
          );
          const key = firstClass ? `${cTag}.${firstClass}` : cTag;
          const bucket = groups.get(key) || { els: [], textSum: 0 };
          bucket.els.push(child);
          bucket.textSum += tLen;
          groups.set(key, bucket);
        }

        for (const [key, group] of groups.entries()) {
          if (group.els.length < 4) continue;
          const avgLen = group.textSum / group.els.length;
          const score = group.els.length * Math.min(avgLen, 220);
          if (score > bestListScore) {
            bestListScore = score;
            bestListCount = group.els.length;
            const cId = container.id && /^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(container.id)
              ? `#${container.id}`
              : (() => {
                  const cls = Array.from(container.classList).find((c) =>
                    /^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(c)
                  );
                  return cls ? `${container.tagName.toLowerCase()}.${cls}` : container.tagName.toLowerCase();
                })();
            bestListHint = `${cId} > ${key}`;
          }
        }
      }

      const hints: string[] = [];
      if (tableCount > 0) hints.push(`${tableCount} data table(s)`);
      if (bestListCount >= 4) hints.push(`repeated list "${bestListHint}" (~${bestListCount} items)`);
      const structureHint =
        hints.length > 0
          ? `Detected structured content (${hints.join(', ')}). Use chrome_dom_query for fast extraction/filtering.`
          : undefined;

      return {
        selectorError: undefined,
        url: window.location.href,
        title: document.title || 'Untitled',
        elements,
        rawText,
        structureHint,
      };
    },
    [maxElements, includeText, scopeSelector ?? null, viewportOnly]
  );
  if (!payload) {
    throw new Error('Failed to capture DOM snapshot from tab.');
  }
  if (payload.selectorError) {
    throw new Error(payload.selectorError);
  }

  return {
    url: payload.url,
    title: payload.title,
    elements: payload.elements,
    excerpt: payload.rawText,
    structureHint: payload.structureHint,
  };
}

export async function readPageText(
  tabId: number,
  options: ReadPageOptions | number = {}
): Promise<ReadPageResult> {
  await assertTabInManagedGroup(tabId);
  const opts: ReadPageOptions =
    typeof options === 'number' ? { maxChars: options } : options;
  const maxChars = Math.min(20000, Math.max(100, opts.maxChars ?? 5000));
  const offset = Math.max(0, opts.offset ?? 0);

  const payload = await runWithGuard(
    tabId,
    (
      limit: number,
      selector: string | null,
      filterText: string | null,
      charOffset: number
    ) => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (!guard) return 'levitate:guard-missing' as const;
      const norm = (s: string): string =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

      const target: Element | null = selector
        ? document.querySelector(selector)
        : document.body;
      if (selector && !target) {
        return {
          notFound: true,
          url: window.location.href,
          title: document.title || 'Untitled',
          totalChars: 0,
          offset: 0,
          truncated: false,
          nextOffset: 0,
          text: '',
        };
      }

      let fullText = (target ? guard.textOf(target) : '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      if (filterText && filterText.trim()) {
        const terms = filterText
          .split('|')
          .map((t) => norm(t.trim()))
          .filter((t) => t.length > 0);
        if (terms.length > 0) {
          const lines = fullText.split(/\r?\n/);
          const keptIndices = new Set<number>();
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? '';
            const nLine = norm(line);
            if (terms.some((term) => nLine.includes(term))) {
              keptIndices.add(i);
              if (line.trim().length < 160) {
                if (i > 0 && (lines[i - 1] ?? '').trim()) keptIndices.add(i - 1);
                if (i + 1 < lines.length && (lines[i + 1] ?? '').trim()) keptIndices.add(i + 1);
              }
            }
          }
          const sorted = [...keptIndices].sort((a, b) => a - b);
          const filteredLines: string[] = [];
          let prevIdx = -2;
          for (const idx of sorted) {
            if (prevIdx >= 0 && idx > prevIdx + 1) {
              filteredLines.push('---');
            }
            filteredLines.push(lines[idx] ?? '');
            prevIdx = idx;
          }
          fullText = filteredLines.join('\n').trim();
        }
      }

      const totalChars = fullText.length;
      const safeOffset = Math.min(charOffset, totalChars);
      const sliced = fullText.slice(safeOffset, safeOffset + limit);
      const nextOffset = safeOffset + sliced.length;

      return {
        notFound: false,
        url: window.location.href,
        title: document.title || 'Untitled',
        totalChars,
        offset: safeOffset,
        truncated: nextOffset < totalChars,
        nextOffset,
        text: sliced,
      };
    },
    [maxChars, opts.selector ?? null, opts.filterText ?? null, offset]
  );
  if (!payload) {
    throw new Error('Failed to extract text from tab.');
  }
  if (payload.notFound) {
    throw new Error(`Selector "${opts.selector}" did not match any element on this page.`);
  }

  return {
    url: payload.url,
    title: payload.title,
    totalChars: payload.totalChars,
    returnedChars: payload.text.length,
    offset: payload.offset,
    truncated: payload.truncated,
    nextOffset: payload.nextOffset,
    content: new PageText(payload.url, payload.title, payload.text),
  };
}

export async function queryDom(
  tabId: number,
  options: DomQueryOptions = {}
): Promise<DomQueryResult> {
  await assertTabInManagedGroup(tabId);
  const mode = options.mode ?? 'auto';
  const includeRefs = options.includeRefs !== false;
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const offset = Math.max(0, options.offset ?? 0);
  const maxItemChars = Math.min(2000, Math.max(40, options.maxItemChars ?? 400));

  const payload = await runWithGuard(
    tabId,
    (
      queryMode: 'auto' | 'elements' | 'tables' | 'lists' | 'inputs' | 'page_state' | 'ax_tree' | 'find',
      rawSelector: string | null,
      rawContainsText: string | null,
      excludeText: string | null,
      fields: Record<string, string> | null,
      assignRefs: boolean,
      itemLimit: number,
      itemOffset: number,
      itemMaxChars: number
    ) => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (!guard) return 'levitate:guard-missing' as const;
      const w = window as unknown as {
        __agyRefs?: Map<string, Element>;
        __agyElToRef?: WeakMap<Element, string>;
        __agyNextDRef?: number;
      };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();
      const elToRef =
        w.__agyElToRef instanceof WeakMap ? w.__agyElToRef : new WeakMap<Element, string>();
      let nextDRef =
        typeof w.__agyNextDRef === 'number' && w.__agyNextDRef > 0 ? w.__agyNextDRef : 0;
      for (const [key, existingEl] of [...refs.entries()]) {
        if (key.startsWith('d') && (!existingEl || !existingEl.isConnected)) {
          refs.delete(key);
        }
      }
      w.__agyRefs = refs;
      w.__agyElToRef = elToRef;
      const allocRef = (targetEl: Element): string => {
        let refId = elToRef.get(targetEl);
        if (!refId) {
          nextDRef += 1;
          refId = `d${nextDRef}`;
          w.__agyNextDRef = nextDRef;
          elToRef.set(targetEl, refId);
        }
        refs.set(refId, targetEl);
        guard.rememberRef(refId, targetEl);
        return refId;
      };

      const norm = (s: string): string =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

      const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

      const normalizeLocator = (
        selInput: string | null,
        txtInput: string | null
      ): { selector: string | null; textFilter: string | null } => {
        const sel = selInput ? selInput.trim() : '';
        const txt = txtInput ? txtInput.trim() : '';
        if (!sel) {
          return { selector: null, textFilter: txt || null };
        }
        const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
        if (textPrefix) {
          const extracted = (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
          return { selector: null, textFilter: txt || extracted || null };
        }
        const pseudoMatch =
          /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(sel);
        if (pseudoMatch) {
          const baseCss = (pseudoMatch[1] || '').trim();
          const extracted = (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
          return {
            selector: baseCss || null,
            textFilter: txt || extracted || null,
          };
        }
        return { selector: sel, textFilter: txt || null };
      };

      const t0 = performance.now();
      const { selector, textFilter: containsText } = normalizeLocator(
        rawSelector,
        rawContainsText
      );

      const SKIP_SHADOW_SCAN_TAGS = new Set([
        'SVG',
        'SCRIPT',
        'STYLE',
        'NOSCRIPT',
        'TEMPLATE',
        'LINK',
        'META',
        'HEAD',
        'PATH',
        'CANVAS',
        'VIDEO',
        'AUDIO',
        'IMG',
        'BR',
        'HR',
      ]);
      let walkedNodes = 0;
      const docShadowRoots: ShadowRoot[] = [];
      const seenShadowRoots = new Set<ShadowRoot>();

      const collectShadowRootsOnce = (startNode: Node | null, depth: number): void => {
        if (!startNode || depth > 4 || docShadowRoots.length >= 80 || walkedNodes >= 12000) {
          return;
        }
        const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
          acceptNode(node) {
            const e = node as Element;
            if (e.id === '__levitate_overlay_host' || SKIP_SHADOW_SCAN_TAGS.has(e.tagName)) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        let cur: Node | null = tw.currentNode;
        if (cur && cur.nodeType === Node.ELEMENT_NODE) {
          walkedNodes += 1;
          const sr = (cur as Element).shadowRoot;
          if (sr && !seenShadowRoots.has(sr)) {
            seenShadowRoots.add(sr);
            docShadowRoots.push(sr);
            collectShadowRootsOnce(sr, depth + 1);
          }
        }
        while ((cur = tw.nextNode()) !== null) {
          walkedNodes += 1;
          if (walkedNodes >= 12000 || docShadowRoots.length >= 80) break;
          const sr = (cur as Element).shadowRoot;
          if (sr && !seenShadowRoots.has(sr)) {
            seenShadowRoots.add(sr);
            docShadowRoots.push(sr);
            collectShadowRootsOnce(sr, depth + 1);
          }
        }
      };
      collectShadowRootsOnce(document.body || document.documentElement, 0);

      const queryAllDeep = (
        root: Document | Element | ShadowRoot,
        sel: string,
        maxNodes = 2500
      ): Element[] => {
        const out: Element[] = [];
        const seen = new Set<Element>();
        const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
          for (const m of nodeRoot.querySelectorAll(sel)) {
            if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
              continue;
            }
            if (!seen.has(m)) {
              seen.add(m);
              out.push(m);
              if (out.length >= maxNodes) return true;
            }
          }
          return false;
        };
        if (addMatches(root)) return out;
        if (docShadowRoots.length === 0) return out;
        const isFullDoc =
          root === document || root === document.body || root === document.documentElement;
        for (const sr of docShadowRoots) {
          if (!isFullDoc && root instanceof Element && !root.contains(sr.host)) {
            continue;
          }
          if (addMatches(sr)) return out;
        }
        return out;
      };

      const matchesExpr = (haystackNorm: string, expr: string): boolean => {
        const terms = expr
          .split('|')
          .map((t) => norm(t.trim()))
          .filter((t) => t.length > 0);
        if (terms.length === 0) return true;
        return terms.some((t) => haystackNorm.includes(t));
      };

      const isFileInput = (el: Element): boolean =>
        el.tagName.toLowerCase() === 'input' &&
        ((el as HTMLInputElement).type || '').toLowerCase() === 'file';

      const getControlLabel = (el: Element): string => {
        const inputEl = el as HTMLInputElement;
        const readLiveLabelText = (node: Element): string => {
          if (!node.querySelector('input, select, textarea, button, option, mat-select')) {
            return cleanText(guard.textOf(node));
          }
          const parts: string[] = [];
          const walk = (n: Node) => {
            if (n.nodeType === Node.TEXT_NODE) {
              const t = cleanText(n.textContent || '');
              if (t) parts.push(t);
              return;
            }
            if (n.nodeType !== Node.ELEMENT_NODE) return;
            const elem = n as Element;
            if (elem.matches('input, select, textarea, button, option, mat-select, script, style')) {
              return;
            }
            for (const child of elem.childNodes) {
              walk(child);
            }
          };
          walk(node);
          return cleanText(parts.join(' '));
        };

        let lbl =
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          '';
        if (!lbl) {
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            const rootNode = el.getRootNode() as Document | ShadowRoot;
            const parts = labelledBy
              .split(/\s+/)
              .map((id) => {
                const refNode =
                  (rootNode && typeof rootNode.querySelector === 'function'
                    ? rootNode.querySelector(`[id="${CSS.escape(id)}"]`)
                    : null) || document.getElementById(id);
                return refNode
                  ? cleanText(guard.textOf(refNode))
                  : '';
              })
              .filter(Boolean);
            if (parts.length > 0) lbl = parts.join(' ');
          }
        }
        if (!lbl && inputEl.id) {
          const rootNode = el.getRootNode() as Document | ShadowRoot;
          const associated =
            (rootNode && typeof rootNode.querySelector === 'function'
              ? rootNode.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`)
              : null) || document.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`);
          if (associated) lbl = readLiveLabelText(associated);
        }
        if (!lbl) {
          const wrapLbl = el.closest('label');
          if (wrapLbl) lbl = readLiveLabelText(wrapLbl);
        }
        if (!lbl) {
          const uiWrap = el.closest(
            '.ant-radio-wrapper, .ant-checkbox-wrapper, .ant-radio-button-wrapper, .MuiFormControlLabel-root, mat-radio-button, mat-checkbox, .form-check'
          );
          if (uiWrap && uiWrap !== el) {
            lbl = readLiveLabelText(uiWrap);
          }
        }
        lbl = cleanText(lbl);
        if (!lbl && !isFileInput(el)) {
          const typeAttr = (el.getAttribute('type') || '').toLowerCase();
          const roleAttr = (el.getAttribute('role') || '').toLowerCase();
          if (typeAttr === 'radio' || typeAttr === 'checkbox' || roleAttr === 'radio' || roleAttr === 'checkbox') {
            const row = el.closest('tr, [role="row"]');
            if (row) {
              const cells = Array.from(row.querySelectorAll('td, [role="cell"]'))
                .map((cell) => readLiveLabelText(cell))
                .filter(Boolean);
              if (cells.length > 0) {
                lbl = cleanText(cells.join(' · ')).slice(0, 80);
              }
            }
          }
        }
        if (!lbl && isFileInput(el)) {
          let ancestor = el.parentElement;
          for (let depth = 0; depth < 5 && ancestor; depth += 1) {
            if (ancestor.querySelectorAll('input[type="file"]').length !== 1) break;
            const heading = ancestor.querySelector(
              'h1,h2,h3,h4,h5,h6,label,strong,b,[class*="title"],[class*="label"]'
            );
            const txt = cleanText(
              (heading as HTMLElement | null)?.innerText ||
                (ancestor as HTMLElement).innerText ||
                ''
            );
            if (txt && txt.length >= 3) {
              lbl = txt;
              break;
            }
            ancestor = ancestor.parentElement;
          }
        }
        if (!lbl) {
          const fieldContainer = el.closest(
            'mat-form-field, .mat-form-field, .mat-mdc-form-field, ng-select, .ng-select, .MuiFormControl-root, .ant-form-item, .form-group, .field'
          );
          if (fieldContainer) {
            const fieldLbl = fieldContainer.querySelector(
              'mat-label, .mat-mdc-floating-label, .ng-placeholder, label, .label, [class*="label"]'
            );
            if (fieldLbl && fieldLbl !== el) {
              lbl = cleanText(guard.textOf(fieldLbl));
            }
          }
        }
        if (!lbl) {
          const parent = el.parentElement;
          if (parent) {
            const sibLbl = parent.querySelector('label, mat-label, .label, [class*="label"]');
            if (sibLbl && sibLbl !== el) {
              lbl = cleanText(guard.textOf(sibLbl));
            }
          }
        }
        if (!lbl && !isFileInput(el)) {
          const ctrlVal = cleanText('value' in el ? String(inputEl.value || '') : '');
          const isValidCand = (cand: string): boolean =>
            Boolean(cand) && cand.length <= 100 && (!ctrlVal || norm(cand) !== norm(ctrlVal));
          const controlSelector =
            'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [contenteditable="true"]';
          let prev = el.previousElementSibling;
          while (prev) {
            if (!prev.matches(controlSelector) && prev.querySelectorAll(controlSelector).length === 0) {
              const cand = readLiveLabelText(prev);
              if (isValidCand(cand)) {
                lbl = cand;
                break;
              }
            }
            prev = prev.previousElementSibling;
          }
          if (!lbl) {
            const inputName = el.getAttribute('name') || '';
            const inputTypeAttr = (el.getAttribute('type') || '').toLowerCase();
            let ancestor = el.parentElement;
            for (let depth = 0; depth < 3 && ancestor; depth += 1) {
              if (ancestor === document.body || ancestor === document.documentElement) break;
              const nestedCtrls = Array.from(ancestor.querySelectorAll(controlSelector)).filter((c) =>
                isFileInput(c) || isVisible(c)
              );
              const singleControl = nestedCtrls.length <= 1;
              const singleRadioGroup =
                inputTypeAttr === 'radio' &&
                Boolean(inputName) &&
                nestedCtrls.length > 1 &&
                nestedCtrls.every(
                  (c) =>
                    c.tagName.toLowerCase() === 'input' &&
                    (c.getAttribute('type') || '').toLowerCase() === 'radio' &&
                    c.getAttribute('name') === inputName
                );
              if (!singleControl && !singleRadioGroup) break;
              for (const tagEl of ancestor.querySelectorAll(
                'label, legend, p, span, strong, b, h1, h2, h3, h4, h5, h6, div'
              )) {
                if (tagEl === el || el.contains(tagEl) || tagEl.contains(el)) continue;
                if (!(el.compareDocumentPosition(tagEl) & Node.DOCUMENT_POSITION_PRECEDING)) continue;
                const cand = readLiveLabelText(tagEl);
                if (isValidCand(cand)) {
                  lbl = cand;
                  break;
                }
              }
              if (!lbl) {
                const cand = readLiveLabelText(ancestor);
                if (isValidCand(cand)) lbl = cand;
              }
              if (lbl) break;
              ancestor = ancestor.parentElement;
            }
          }
        }
        return lbl.slice(0, 120);
      };

      const isVisible = (el: Element): boolean => {
        if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return false;
        const htmlEl = el as HTMLElement & {
          checkVisibility?: (opts?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean;
        };
        if (typeof htmlEl.checkVisibility === 'function') {
          return htmlEl.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
        }
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };

      const buildSelectorHint = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        if (el.id && /^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(el.id)) {
          return `${tag}#${el.id}`;
        }
        const cleanClasses = Array.from(el.classList)
          .filter((c) => /^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(c))
          .slice(0, 2);
        return cleanClasses.length > 0 ? `${tag}.${cleanClasses.join('.')}` : tag;
      };

      const sanitizeCell = (v: string): string =>
        v.replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim();

      const formatInputRow = (el: Element): { cells: string[]; text: string } => {
        const tag = el.tagName.toLowerCase();
        const inputEl = el as HTMLInputElement;
        const inputType = tag === 'input' ? (inputEl.type || 'text').toLowerCase() : '';
        const ngSelectHost = el.tagName.toLowerCase() === 'ng-select' ? el : el.closest('ng-select');
        const isCustomDropdown =
          Boolean(ngSelectHost) ||
          el.classList.contains('combo__trigger') ||
          el.getAttribute('aria-haspopup') === 'listbox' ||
          el.getAttribute('aria-haspopup') === 'menu';
        const tagLabel = ngSelectHost
          ? 'ng-select'
          : inputType
            ? `input[${inputType}]`
            : isCustomDropdown
              ? 'dropdown'
              : tag;
        const nameAttr =
          el.getAttribute('name') ||
          el.id ||
          el.getAttribute('formcontrolname') ||
          '';
        const lbl = getControlLabel(el);

        let valDisplay = '';
        if (inputType === 'file') {
          if (inputEl.files && inputEl.files.length > 0) {
            valDisplay = Array.from(inputEl.files)
              .map((f) => `${f.name} (${Math.max(1, Math.round(f.size / 1024))}KB)`)
              .join(', ');
          } else {
            valDisplay = '(empty)';
          }
        } else if (inputType === 'checkbox' || inputType === 'radio') {
          valDisplay = `checked=${Boolean(inputEl.checked)}`;
        } else if (el.getAttribute('role') === 'checkbox' || el.getAttribute('role') === 'switch') {
          valDisplay = `checked=${el.getAttribute('aria-checked') === 'true'}`;
        } else if (tag === 'select') {
          const selEl = el as HTMLSelectElement;
          const optText = cleanText(selEl.selectedOptions?.[0]?.text || '');
          valDisplay = optText && selEl.value ? `${optText} (${selEl.value})` : selEl.value || optText;
        } else if ('value' in el) {
          valDisplay = guard.valueOf(el);
          if (!valDisplay && ngSelectHost) {
            valDisplay = cleanText(
              ngSelectHost.querySelector('.ng-value-label, .ng-value')?.textContent || ''
            );
          }
        } else {
          valDisplay = cleanText(guard.textOf(el));
        }
        if (valDisplay.length > itemMaxChars) {
          valDisplay = `${valDisplay.slice(0, itemMaxChars - 3)}...`;
        }

        const stateFlags: string[] = [];
        if ((el as HTMLInputElement).disabled || el.getAttribute('aria-disabled') === 'true') {
          stateFlags.push('disabled');
        }
        if ((el as HTMLInputElement).readOnly) {
          stateFlags.push('readonly');
        }
        if ((el as HTMLInputElement).required || el.getAttribute('aria-required') === 'true') {
          stateFlags.push('required');
        }
        if (inputType === 'file' && !isVisible(el)) {
          stateFlags.push('hidden');
        }
        const stateStr = stateFlags.length > 0 ? stateFlags.join(',') : 'ok';
        const cells = [tagLabel, nameAttr, lbl, valDisplay, stateStr];
        return { cells, text: cells.join(' | ') };
      };

      const compactHref = (rawHref: string): string => {
        if (!rawHref) return '';
        const trimmed = rawHref.trim();
        if (!trimmed || trimmed === '#' || trimmed.startsWith('javascript:')) return '';
        try {
          const parsed = new URL(trimmed, window.location.href);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
          if (parsed.origin === window.location.origin) {
            const rel = `${parsed.pathname}${parsed.search}`;
            return rel.length <= 120 ? rel : `${rel.slice(0, 117)}...`;
          }
          const full = parsed.toString();
          return full.length <= 120 ? full : `${full.slice(0, 117)}...`;
        } catch {
          return '';
        }
      };

      const extractPrimaryHref = (el: Element): string => {
        if (el.tagName.toLowerCase() === 'a') {
          return compactHref((el as HTMLAnchorElement).href || el.getAttribute('href') || '');
        }
        for (const a of el.querySelectorAll('a[href]')) {
          const h = compactHref((a as HTMLAnchorElement).href || a.getAttribute('href') || '');
          if (h) return h;
        }
        return '';
      };

      const findPrimaryClickable = (el: Element): Element => {
        const selfClickable =
          'a[href], button, [role="button"], input, select, textarea, [tabindex]:not([tabindex="-1"])';
        if (el.matches(selfClickable)) return el;
        const candidates = el.querySelectorAll(
          'a[href], button, [role="button"], [tabindex]:not([tabindex="-1"])'
        );
        for (const c of candidates) {
          if (isVisible(c)) return c;
        }
        return el;
      };

      const extractFields = (
        el: Element,
        fieldSpec: Record<string, string>
      ): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [name, rawSpec] of Object.entries(fieldSpec)) {
          const spec = rawSpec.trim();
          let val = '';
          if (spec.startsWith('@')) {
            const attr = spec.slice(1).trim();
            if (attr === 'href' && el instanceof HTMLAnchorElement) {
              val = el.href || el.getAttribute('href') || '';
            } else {
              val = guard.attribute(el, attr);
            }
          } else if (spec.includes('@')) {
            const atIdx = spec.lastIndexOf('@');
            const subSel = spec.slice(0, atIdx).trim();
            const attr = spec.slice(atIdx + 1).trim();
            let target: Element | null = el;
            if (subSel) {
              try {
                target = el.querySelector(subSel);
              } catch {
                target = null;
              }
            }
            if (target) {
              if (attr === 'href' && target instanceof HTMLAnchorElement) {
                val = target.href || target.getAttribute('href') || '';
              } else if (attr === 'value' && 'value' in target) {
                val = guard.valueOf(target);
              } else {
                val = guard.attribute(target, attr);
              }
            }
          } else if (spec === 'text' || spec === 'innerText' || spec === 'textContent') {
            val = cleanText(guard.textOf(el));
          } else if (spec === 'href') {
            if (el instanceof HTMLAnchorElement) {
              val = el.href || el.getAttribute('href') || '';
            } else {
              const anchor = el.querySelector('a[href]') as HTMLAnchorElement | null;
              val = anchor
                ? anchor.href || anchor.getAttribute('href') || ''
                : el.getAttribute('href') || '';
            }
          } else if (spec === 'src' || spec === 'alt') {
            if (el.tagName.toLowerCase() === 'img') {
              val = el.getAttribute(spec) || '';
            } else {
              const img = el.querySelector('img');
              val = img ? img.getAttribute(spec) || '' : el.getAttribute(spec) || '';
            }
          } else if (spec) {
            let target: Element | null = null;
            try {
              target = el.querySelector(spec);
            } catch {
              target = null;
            }
            if (target) {
              val = cleanText(guard.textOf(target));
            } else if (/^[a-z][a-z0-9-]*$/i.test(spec)) {
              val = guard.attribute(el, spec);
            }
          }
          if (val) {
            out[name] = val.slice(0, itemMaxChars);
          }
        }
        return out;
      };

      const extractRowData = (
        el: Element,
        headers: string[] | null
      ): { text: string; cells?: string[]; columns?: Record<string, string>; href?: string } => {
        if (isFileInput(el)) {
          const inp = el as HTMLInputElement;
          const lbl = getControlLabel(el) || inp.name || inp.id || 'file input';
          const fileNames =
            inp.files && inp.files.length > 0
              ? Array.from(inp.files).map((f) => f.name).join(', ')
              : 'empty';
          const text = cleanText(`${lbl} [${fileNames}]`).slice(0, itemMaxChars);
          return { text };
        }

        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || '';
        const isTableRow = tag === 'tr' || role === 'row';
        let cells: string[] = [];

        if (isTableRow) {
          const cellNodes = el.querySelectorAll(
            ':scope > th, :scope > td, [role="cell"], [role="gridcell"], [role="columnheader"]'
          );
          for (const c of cellNodes) {
            const txt = cleanText(guard.textOf(c));
            if (txt) cells.push(txt);
          }
        } else {
          let rowHost: Element = el;
          const visibleDirect = Array.from(rowHost.children).filter((c) => isVisible(c));
          if (visibleDirect.length === 1 && visibleDirect[0]) {
            const grand = Array.from(visibleDirect[0].children).filter((c) => isVisible(c));
            if (grand.length >= 2 && grand.length <= 12) {
              rowHost = visibleDirect[0];
            }
          }
          const colNodes = Array.from(rowHost.children).filter((c) => isVisible(c));
          if (colNodes.length >= 2 && colNodes.length <= 12) {
            for (const col of colNodes) {
              const txt = cleanText(guard.textOf(col));
              if (txt) cells.push(txt);
            }
          }
        }

        let summaryText =
          cells.length >= 2
            ? cells.join(' | ')
            : cleanText(guard.textOf(el));

        if (summaryText.length > itemMaxChars) {
          summaryText = `${summaryText.slice(0, itemMaxChars - 3)}...`;
        }

        let columns: Record<string, string> | undefined;
        if (headers && headers.length >= 2 && cells.length >= 2) {
          columns = {};
          const count = Math.min(headers.length, cells.length);
          for (let i = 0; i < count; i += 1) {
            const h = headers[i];
            const v = cells[i];
            if (h && v !== undefined) {
              columns[h] = v;
            }
          }
        }

        const href = !isTableRow ? extractPrimaryHref(el) : '';

        return {
          text: summaryText,
          cells: cells.length >= 2 ? cells : undefined,
          columns,
          href: href || undefined,
        };
      };

      const url = window.location.href;
      const title = document.title || 'Untitled';

      let explicitNodes: Element[] | null = null;
      let scopeRoot: Element = document.body || document.documentElement;
      if (selector && selector.trim()) {
        try {
          explicitNodes = queryAllDeep(document, selector);
        } catch (err) {
          return {
            selectorError: `Invalid CSS selector "${selector}" (${err instanceof Error ? err.message : String(err)}). Use standard CSS in "selector" and plain text in "containsText"/"textMatch" (do not use :has-text or :contains).`,
            url,
            title,
            modeUsed: queryMode,
            detectedSelector: undefined as string | undefined,
            headers: undefined as string[] | undefined,
            fieldKeys: undefined as string[] | undefined,
            totalScanned: 0,
            totalMatched: 0,
            returned: 0,
            offset: itemOffset,
            hasMore: false,
            nextOffset: itemOffset,
            truncatedBySize: false,
            rows: [] as string[],
            domMs: Math.round(performance.now() - t0),
            scannedNodes: walkedNodes,
            shadowRoots: docShadowRoots.length,
          };
        }
        if (explicitNodes.length === 0) {
          return {
            selectorError: undefined,
            url,
            title,
            modeUsed: queryMode,
            detectedSelector: selector,
            headers: undefined as string[] | undefined,
            fieldKeys: undefined as string[] | undefined,
            totalScanned: 0,
            totalMatched: 0,
            returned: 0,
            offset: itemOffset,
            hasMore: false,
            nextOffset: itemOffset,
            truncatedBySize: false,
            rows: [] as string[],
            domMs: Math.round(performance.now() - t0),
            scannedNodes: walkedNodes,
            shadowRoots: docShadowRoots.length,
          };
        }
        scopeRoot = explicitNodes[0]!;
      }

      const detectTable = (
        root: Element
      ): { items: Element[]; headers?: string[]; detectedSelector: string } | null => {
        const tables: Element[] = [];
        if (root.matches('table, [role="table"], [role="grid"]')) {
          tables.push(root);
        }
        for (const t of queryAllDeep(root, 'table, [role="table"], [role="grid"]', 100)) {
          tables.push(t);
        }
        let bestTable: Element | null = null;
        let bestRowCount = 0;
        for (const t of tables) {
          if (!isVisible(t)) continue;
          const rows = t.querySelectorAll('tr, [role="row"]');
          if (rows.length >= 2 && rows.length > bestRowCount) {
            bestRowCount = rows.length;
            bestTable = t;
          }
        }
        if (!bestTable) return null;

        const isNativeTable = bestTable.tagName.toLowerCase() === 'table';
        const colHeaders: string[] = [];
        let items: Element[] = [];
        if (isNativeTable) {
          const thead = bestTable.querySelector(':scope > thead');
          if (thead) {
            const hRows = thead.querySelectorAll('tr');
            const lastHRow = hRows[hRows.length - 1];
            if (lastHRow) {
              for (const cell of lastHRow.querySelectorAll('th, td')) {
                colHeaders.push(cleanText(guard.textOf(cell)));
              }
            }
            items = Array.from(bestTable.querySelectorAll(':scope > tbody > tr')).filter((r) =>
              isVisible(r)
            );
          } else {
            const allRows = Array.from(
              bestTable.querySelectorAll(':scope > tbody > tr, :scope > tr')
            ).filter((r) => isVisible(r));
            const firstRow = allRows[0];
            if (firstRow && firstRow.querySelectorAll(':scope > th').length > 0) {
              for (const cell of firstRow.querySelectorAll(':scope > th, :scope > td')) {
                colHeaders.push(cleanText(guard.textOf(cell)));
              }
              items = allRows.slice(1);
            } else {
              items = allRows;
            }
          }
        } else {
          const allAriaRows = Array.from(bestTable.querySelectorAll('[role="row"]')).filter((r) =>
            isVisible(r)
          );
          const firstRow = allAriaRows[0];
          if (firstRow && firstRow.querySelectorAll('[role="columnheader"]').length > 0) {
            for (const ch of firstRow.querySelectorAll('[role="columnheader"]')) {
              colHeaders.push(cleanText(guard.textOf(ch)));
            }
            items = allAriaRows.slice(1);
          } else {
            items = allAriaRows;
          }
        }
        if (items.length === 0) return null;
        return {
          items,
          headers: colHeaders.some((h) => h.length > 0)
            ? colHeaders.map((h, idx) => h || `col_${idx + 1}`)
            : undefined,
          detectedSelector: buildSelectorHint(bestTable),
        };
      };

      const scanListRoot = (
        searchRoot: Element
      ): { items: Element[]; detectedSelector: string } | null => {
        const candidates: Element[] = [];
        const candSet = new Set<Element>();
        const ignoreChromes = !searchRoot.closest('nav, header, footer, aside');
        const addCandidate = (el: Element): void => {
          if (candSet.has(el)) return;
          if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) return;
          if (ignoreChromes && el.closest('nav, header, footer, aside')) return;
          if (el.children.length < 3) return;
          candSet.add(el);
          candidates.push(el);
        };

        addCandidate(searchRoot);
        let structAdded = 0;
        for (const el of searchRoot.querySelectorAll(
          'ol, ul, [role="list"], [role="feed"], [role="grid"], section, article, main, tbody'
        )) {
          if (structAdded >= 250) break;
          if (el.children.length >= 3) {
            addCandidate(el);
            structAdded += 1;
          }
        }
        for (const el of searchRoot.querySelectorAll('div')) {
          if (candidates.length >= 400) break;
          if (el.children.length >= 3) {
            addCandidate(el);
          }
        }

        let bestGroup: Element[] = [];
        let bestScore = 0;
        let bestKey = '';
        let bestParent: Element | null = null;

        for (const container of candidates) {
          const byTagClass = new Map<string, { els: Element[]; textSum: number }>();
          const byTagOnly = new Map<string, { els: Element[]; textSum: number }>();

          for (const child of container.children) {
            const cTag = child.tagName.toLowerCase();
            if (cTag === 'script' || cTag === 'style' || cTag === 'template' || cTag === 'noscript') {
              continue;
            }
            const rect = child.getBoundingClientRect();
            if (rect.width <= 1 || rect.height <= 1) continue;
            const txtLen = (child.textContent || '').trim().length;
            if (txtLen < 15 || txtLen > 2500) continue;

            const firstClass = Array.from(child.classList).find((c) =>
              /^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(c)
            );
            const tcKey = firstClass ? `${cTag}.${firstClass}` : cTag;
            const tcBucket = byTagClass.get(tcKey) || { els: [], textSum: 0 };
            tcBucket.els.push(child);
            tcBucket.textSum += txtLen;
            byTagClass.set(tcKey, tcBucket);

            const tBucket = byTagOnly.get(cTag) || { els: [], textSum: 0 };
            tBucket.els.push(child);
            tBucket.textSum += txtLen;
            byTagOnly.set(cTag, tBucket);
          }

          const pTag = container.tagName.toLowerCase();
          const pRole = container.getAttribute('role') || '';
          let bonus = 1.0;
          if (pTag === 'ol' || pTag === 'ul' || pRole === 'list' || pRole === 'feed') {
            bonus *= 1.25;
          }
          if (container.closest('main, [role="main"]')) {
            bonus *= 1.25;
          }

          for (const [key, bucket] of [...byTagClass.entries(), ...byTagOnly.entries()]) {
            if (bucket.els.length < 3) continue;
            const avgLen = bucket.textSum / bucket.els.length;
            if (avgLen < 15 || avgLen > 2500) continue;
            let score = bucket.els.length * Math.min(avgLen, 220) * bonus;
            if (avgLen < 25) score *= 0.6;
            if (score > bestScore) {
              bestScore = score;
              bestGroup = bucket.els;
              bestKey = key;
              bestParent = container;
            }
          }
        }

        if (bestGroup.length < 3 || !bestParent) return null;
        return {
          items: bestGroup,
          detectedSelector: `${buildSelectorHint(bestParent)} > ${bestKey}`,
        };
      };

      const detectList = (
        root: Element
      ): { items: Element[]; detectedSelector: string } | null => {
        const primaryMain =
          root === document.body || root === document.documentElement
            ? root.querySelector('main, [role="main"], #root-app, #main-content, article')
            : null;
        if (primaryMain) {
          const hit = scanListRoot(primaryMain);
          if (hit) return hit;
        }
        return scanListRoot(root);
      };

      if (queryMode === 'page_state') {
        const inputSelector =
          'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], .combo__trigger, [aria-haspopup="listbox"], [aria-haspopup="menu"]';
        const nativeControlSubSelector =
          'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"]';
        const buttonSelector =
          'button, [role="button"], [role="tab"], input[type="submit"], input[type="button"], a[role="button"], .ant-segmented-item, .ant-radio-button-wrapper, .ant-tabs-tab';

        const vw = Math.max(window.innerWidth || 0, document.documentElement?.clientWidth || 0);
        const isPageStateVisible = (el: Element): boolean => {
          if (el.closest('[aria-hidden="true"], [inert]')) return false;
          if (isFileInput(el)) return true;
          if (!isVisible(el)) return false;
          if (vw > 0) {
            const rect = el.getBoundingClientRect();
            if (rect.right <= 0 || rect.left >= vw) return false;
          }
          return true;
        };

        const headings = queryAllDeep(scopeRoot, 'h1, h2, h3', 40)
          .filter((el) => isPageStateVisible(el))
          .map((el) => cleanText(guard.textOf(el)))
          .filter(Boolean)
          .slice(0, 8);

        const alertEls = queryAllDeep(
          scopeRoot,
          '[role="alert"], .alert, .error, .mat-error, .mat-mdc-error, .invalid-feedback, [aria-invalid="true"]',
          40
        ).filter((el) => isPageStateVisible(el));
        const alerts: string[] = [];
        for (const a of alertEls) {
          if (alerts.length >= 6) break;
          let msg = cleanText(guard.textOf(a));
          if (!msg && a.getAttribute('aria-invalid') === 'true') {
            const lbl = getControlLabel(a);
            const vMsg = (a as HTMLInputElement).validationMessage || 'invalid';
            msg = lbl ? `${lbl}: ${vMsg}` : vMsg;
          }
          if (msg) alerts.push(sanitizeCell(msg.slice(0, 180)));
        }

        const rawInputs = queryAllDeep(scopeRoot, inputSelector, 500).filter((el) => {
          if (!isPageStateVisible(el)) return false;
          if (
            (el.classList.contains('combo__trigger') || el.hasAttribute('aria-haspopup')) &&
            el.querySelector(nativeControlSubSelector)
          ) {
            return false;
          }
          return true;
        });
        const rawButtons = queryAllDeep(scopeRoot, buttonSelector, 300).filter((el) =>
          isPageStateVisible(el)
        );

        const matchedInputs: Array<{ el: Element; cells: string[] }> = [];
        for (const inp of rawInputs) {
          const info = formatInputRow(inp);
          const blob = norm(info.text);
          if (containsText && !matchesExpr(blob, containsText)) continue;
          if (excludeText && matchesExpr(blob, excludeText)) continue;
          matchedInputs.push({ el: inp, cells: info.cells });
        }

        const isOpenPopupOption = (opt: Element): boolean => {
          if (!isPageStateVisible(opt)) return false;
          if (
            opt.getAttribute('aria-disabled') === 'true' ||
            opt.classList.contains('mat-option-disabled') ||
            opt.classList.contains('mat-mdc-option-disabled') ||
            opt.classList.contains('disabled')
          ) {
            return false;
          }
          if (opt.closest('nav, aside, [role="navigation"], .ant-layout-sider, .ant-menu-inline')) {
            return false;
          }
          if (opt.closest('.ant-menu-vertical') && !opt.closest('.ant-menu-submenu-popup')) {
            return false;
          }
          if (opt.matches('[role="menuitem"]') || Boolean(opt.closest('[role="menu"]'))) {
            if (
              opt.closest(
                '.ant-dropdown, .ant-menu-submenu-popup, .MuiPopover-paper, .MuiMenu-paper, .cdk-overlay-pane, [data-radix-popper-content-wrapper], .dropdown-menu.show'
              )
            ) {
              return true;
            }
            let cur: Element | null = opt.closest('[role="menu"]') || opt.parentElement;
            for (let depth = 0; depth < 4 && cur; depth += 1) {
              const pos = window.getComputedStyle(cur).position;
              if (pos === 'fixed' || pos === 'absolute') return true;
              cur = cur.parentElement;
            }
            return false;
          }
          return true;
        };

        const openOptionEls = queryAllDeep(
          scopeRoot,
          '[role="listbox"] [role="option"], [role="menu"] [role="menuitem"], mat-option, .mat-mdc-option, .ng-dropdown-panel .ng-option, .ng-option, .vs__dropdown-option, .choices__item--selectable, .combo-menu .combo-option, .combo-option, [id^="react-select-"][id*="-option-"], [class*="react-select__option"], .ant-picker-dropdown:not(.ant-picker-dropdown-hidden) .ant-picker-cell-in-view:not(.ant-picker-cell-disabled), .MuiPickersDay-root:not(.Mui-disabled), .mat-calendar-body-cell:not(.mat-calendar-body-disabled)',
          80
        ).filter((opt) => isOpenPopupOption(opt));
        const openOptions: Array<{ el: Element; text: string }> = [];
        const seenOpenOptTexts = new Set<string>();
        for (const opt of openOptionEls) {
          const txt = cleanText(guard.textOf(opt));
          if (!txt) continue;
          const nTxt = norm(txt);
          if (seenOpenOptTexts.has(nTxt)) continue;
          seenOpenOptTexts.add(nTxt);
          openOptions.push({ el: opt, text: txt.slice(0, 80) });
          if (openOptions.length >= 20) break;
        }

        const isModalRegion = (el: Element): boolean =>
          Boolean(
            el.closest(
              '[role="dialog"], [aria-modal="true"], mat-dialog-container, .mat-mdc-dialog-container, .ant-modal, .MuiDialog-root, .modal.show'
            )
          );
        const isPrimaryRegion = (el: Element): boolean =>
          !isModalRegion(el) &&
          Boolean(el.closest('main, [role="main"], form')) &&
          !el.closest('nav, aside, header, footer');
        const orderedButtons = [
          ...rawButtons.filter((b) => isModalRegion(b)),
          ...rawButtons.filter((b) => isPrimaryRegion(b)),
          ...rawButtons.filter((b) => !isModalRegion(b) && !isPrimaryRegion(b)),
        ];

        const extractIconHint = (btn: Element): string => {
          const matIcon = btn.querySelector('mat-icon, .material-icons, .material-symbols-outlined');
          if (matIcon) {
            const t = cleanText(matIcon.textContent || '');
            if (t) return t;
          }
          const svgLbl = btn.querySelector('svg[aria-label], svg title');
          if (svgLbl) {
            const t = cleanText(svgLbl.getAttribute('aria-label') || svgLbl.textContent || '');
            if (t) return t;
          }
          const iconEl = btn.querySelector('[class*="fa-"], [class*="lucide-"], [class*="bi-"]');
          if (iconEl) {
            const cls = Array.from(iconEl.classList).find((c) =>
              /^(?:fa|lucide|bi)-[a-z0-9-]+$/i.test(c) && !/^(?:fa-solid|fa-regular|fa-brands|fa-lg|fa-sm|fa-xs)$/i.test(c)
            );
            if (cls) return cls.replace(/^(?:fa|lucide|bi)-/i, '');
          }
          return '';
        };

        const matchedButtons: Array<{ el: Element; label: string; disabled: boolean; selected: boolean }> = [];
        for (const btn of orderedButtons) {
          const primaryTxt = cleanText(
            btn.getAttribute('aria-label') ||
              btn.getAttribute('title') ||
              guard.textOf(btn) ||
              (btn as HTMLInputElement).value ||
              ''
          );
          const iconHint = extractIconHint(btn);
          const lbl = (primaryTxt || iconHint).slice(0, 80);
          if (!lbl) continue;
          const blob = norm(`${lbl} ${iconHint}`);
          if (containsText && !matchesExpr(blob, containsText)) continue;
          if (excludeText && matchesExpr(blob, excludeText)) continue;
          const disabled =
            Boolean((btn as HTMLButtonElement).disabled) ||
            btn.getAttribute('aria-disabled') === 'true';
          const selected =
            btn.getAttribute('aria-selected') === 'true' ||
            btn.getAttribute('aria-pressed') === 'true' ||
            btn.classList.contains('ant-segmented-item-selected') ||
            btn.classList.contains('ant-radio-button-wrapper-checked') ||
            btn.classList.contains('ant-tabs-tab-active');
          matchedButtons.push({ el: btn, label: lbl, disabled, selected });
          if (matchedButtons.length >= 40) break;
        }

        const buttonElSet = new Set<Element>(matchedButtons.map((b) => b.el));
        let previewKind: 'TABLE' | 'LIST' | null = null;
        let previewSelector = '';
        let previewTotal = 0;
        const previewEntries: Array<{ el: Element; text: string; href?: string }> = [];
        const previewHrefSet = new Set<string>();
        const previewLinks: Array<{ el: Element; label: string; href: string }> = [];
        let pageExcerpt = '';
        let tableCount = 0;
        let listContainers = scopeRoot.querySelectorAll('ul, ol, [role="list"]').length;

        const isActiveFormPage = matchedInputs.length >= 3 && matchedButtons.length >= 2;

        if (matchedInputs.length <= 8) {
          const tbl = detectTable(scopeRoot);
          if (tbl) {
            tableCount = queryAllDeep(scopeRoot, 'table, [role="table"], [role="grid"]', 50).filter(
              (t) => isVisible(t) && t.querySelectorAll('tr, [role="row"]').length >= 2
            ).length;
            previewKind = 'TABLE';
            previewSelector = tbl.detectedSelector;
            previewTotal = tbl.items.length;
            for (const itemEl of tbl.items.slice(0, 5)) {
              const row = extractRowData(itemEl, tbl.headers ?? null);
              const shortText =
                row.text.length > 150 ? `${row.text.slice(0, 147)}...` : row.text;
              if (shortText) {
                previewEntries.push({ el: findPrimaryClickable(itemEl), text: shortText });
              }
            }
          } else if (!isActiveFormPage) {
            const lst = detectList(scopeRoot);
            if (lst) {
              previewKind = 'LIST';
              previewSelector = lst.detectedSelector;
              previewTotal = lst.items.length;
              listContainers = Math.max(listContainers, 1);
              for (const itemEl of lst.items.slice(0, 5)) {
                const row = extractRowData(itemEl, null);
                const shortText =
                  row.text.length > 150 ? `${row.text.slice(0, 147)}...` : row.text;
                if (row.href) previewHrefSet.add(row.href);
                if (shortText || row.href) {
                  previewEntries.push({
                    el: findPrimaryClickable(itemEl),
                    text: shortText,
                    href: row.href,
                  });
                }
              }
            }
          }

          if (!isActiveFormPage) {
            const rawAnchors = queryAllDeep(scopeRoot, 'a[href]', 250).filter((el) =>
              isPageStateVisible(el)
            );
            const orderedAnchors = [
              ...rawAnchors.filter(
                (a) =>
                  Boolean(a.closest('main, [role="main"], article, [role="dialog"]')) &&
                  !a.closest('nav, header, footer, aside')
              ),
              ...rawAnchors.filter(
                (a) =>
                  !a.closest('main, [role="main"], article, [role="dialog"]') ||
                  Boolean(a.closest('nav, header, footer, aside'))
              ),
            ];
            const seenLinkKeys = new Set<string>();
            for (const a of orderedAnchors) {
              if (buttonElSet.has(a)) continue;
              const href = compactHref((a as HTMLAnchorElement).href || a.getAttribute('href') || '');
              if (!href || previewHrefSet.has(href)) continue;
              const lbl = cleanText(
                a.getAttribute('aria-label') ||
                  a.getAttribute('title') ||
                  guard.textOf(a)
              ).slice(0, 80);
              if (!lbl) continue;
              const blob = norm(`${lbl} ${href}`);
              if (containsText && !matchesExpr(blob, containsText)) continue;
              if (excludeText && matchesExpr(blob, excludeText)) continue;
              const dedupKey = `${norm(lbl)}|${href}`;
              if (seenLinkKeys.has(dedupKey)) continue;
              seenLinkKeys.add(dedupKey);
              previewLinks.push({ el: a, label: lbl, href });
              if (previewLinks.length >= 15) break;
            }
          }

          if (
            matchedInputs.length === 0 &&
            previewEntries.length === 0 &&
            matchedButtons.length <= 10
          ) {
            const excerptRoot =
              scopeRoot.querySelector('main, [role="main"], article') || scopeRoot;
            pageExcerpt = cleanText(
              guard.textOf(excerptRoot)
            ).slice(0, 600);
          }
        } else {
          tableCount = queryAllDeep(scopeRoot, 'table, [role="table"], [role="grid"]', 50).filter(
            (t) => isVisible(t) && t.querySelectorAll('tr, [role="row"]').length >= 2
          ).length;
        }

        const lines: string[] = [];
        let bytes = 0;
        let truncatedBySize = false;
        const pushLine = (line: string): boolean => {
          if (lines.length > 0 && bytes + line.length + 1 > 6800) {
            truncatedBySize = true;
            return false;
          }
          bytes += line.length + 1;
          lines.push(line);
          return true;
        };

        pushLine(
          `[PAGE] url=${url} | title=${sanitizeCell(title)}${
            headings.length > 0 ? ` | headings=${headings.map((h) => sanitizeCell(h)).join(' / ')}` : ''
          }`
        );
        if (alerts.length > 0) {
          pushLine(`[ALERTS] ${alerts.join(' ; ')}`);
        }

        let returnedItems = 0;
        let inputsShown = 0;

        if (matchedInputs.length > 0) {
          pushLine(`[INPUTS (${matchedInputs.length})]`);
          pushLine(
            assignRefs
              ? '# | ref | tag | name | label | value | state'
              : '# | tag | name | label | value | state'
          );
          const safeStart = Math.min(itemOffset, matchedInputs.length);
          for (let i = safeStart; i < matchedInputs.length && i - safeStart < itemLimit; i += 1) {
            const item = matchedInputs[i]!;
            let refId = '';
            if (assignRefs) {
              refId = allocRef(item.el);
            }
            const cols = assignRefs
              ? [String(i + 1), refId, ...item.cells.map(sanitizeCell)]
              : [String(i + 1), ...item.cells.map(sanitizeCell)];
            if (!pushLine(cols.join(' | '))) break;
            inputsShown += 1;
            returnedItems += 1;
          }
        }

        if (!truncatedBySize && openOptions.length > 0) {
          pushLine(`[OPEN OPTIONS (${openOptions.length})]`);
          for (let i = 0; i < openOptions.length; i += 1) {
            const opt = openOptions[i]!;
            let refPart = '';
            if (assignRefs) {
              const refId = allocRef(opt.el);
              refPart = `${refId} | `;
            }
            if (!pushLine(`${i + 1} | ${refPart}${sanitizeCell(opt.text)}`)) {
              break;
            }
            returnedItems += 1;
          }
        }

        if (!truncatedBySize && previewKind && previewEntries.length > 0) {
          pushLine(
            `[${previewKind} PREVIEW (total=${previewTotal} | selector=${previewSelector})]`
          );
          for (let i = 0; i < previewEntries.length; i += 1) {
            const entry = previewEntries[i]!;
            let refPart = '';
            if (assignRefs) {
              const refId = allocRef(entry.el);
              refPart = `${refId} | `;
            }
            const urlPart = entry.href ? ` | url=${sanitizeCell(entry.href)}` : '';
            if (!pushLine(`${i + 1} | ${refPart}${sanitizeCell(entry.text)}${urlPart}`)) {
              break;
            }
            returnedItems += 1;
          }
        }

        if (!truncatedBySize && previewLinks.length > 0) {
          pushLine(`[LINKS (${previewLinks.length})]`);
          for (let i = 0; i < previewLinks.length; i += 1) {
            const lnk = previewLinks[i]!;
            let refPart = '';
            if (assignRefs) {
              const refId = allocRef(lnk.el);
              refPart = `${refId} | `;
            }
            if (
              !pushLine(
                `${i + 1} | ${refPart}${sanitizeCell(lnk.label)} | url=${sanitizeCell(lnk.href)}`
              )
            ) {
              break;
            }
            returnedItems += 1;
          }
        }

        if (!truncatedBySize && matchedButtons.length > 0) {
          pushLine(`[BUTTONS (${matchedButtons.length})]`);
          for (let i = 0; i < matchedButtons.length; i += 1) {
            const b = matchedButtons[i]!;
            let refPart = '';
            if (assignRefs) {
              const refId = allocRef(b.el);
              refPart = `${refId} | `;
            }
            if (
              !pushLine(
                `${i + 1} | ${refPart}${sanitizeCell(b.label)} | ${b.disabled ? 'disabled' : 'enabled'}${b.selected ? ' | selected' : ''}`
              )
            ) {
              break;
            }
            returnedItems += 1;
          }
        }

        if (!truncatedBySize && pageExcerpt) {
          pushLine(`[EXCERPT] ${sanitizeCell(pageExcerpt)}`);
        }

        pushLine(
          `[STRUCTURE] tables=${tableCount} listContainers=${listContainers}${
            previewKind ? ` ${previewKind.toLowerCase()}Items=${previewTotal}` : ''
          }`
        );

        const totalScanned =
          rawInputs.length + rawButtons.length + previewEntries.length + previewLinks.length;
        const totalMatched =
          matchedInputs.length +
          matchedButtons.length +
          previewEntries.length +
          previewLinks.length;
        const safeInputOffset = Math.min(itemOffset, matchedInputs.length);
        const nextInputOffset = safeInputOffset + inputsShown;
        return {
          selectorError: undefined,
          url,
          title,
          modeUsed: 'page_state',
          detectedSelector: selector || undefined,
          headers: undefined as string[] | undefined,
          fieldKeys: undefined as string[] | undefined,
          totalScanned,
          totalMatched,
          returned: returnedItems,
          offset: safeInputOffset,
          hasMore: nextInputOffset < matchedInputs.length,
          nextOffset: nextInputOffset,
          truncatedBySize,
          rows: lines,
          domMs: Math.round(performance.now() - t0),
          scannedNodes: walkedNodes,
          shadowRoots: docShadowRoots.length,
        };
      }

      if (queryMode === 'find') {
        const findSelector = [
          'input:not([type="hidden"])',
          'textarea',
          'select',
          'mat-select',
          'ng-select',
          'button',
          '[role="button"]',
          '[role="combobox"]',
          '[role="textbox"]',
          '[role="checkbox"]',
          '[role="radio"]',
          '[role="switch"]',
          '[role="tab"]',
          '[role="option"]',
          '[role="menuitem"]',
          'mat-option',
          '.mat-mdc-option',
          '.ng-dropdown-panel .ng-option',
          '.ant-select-item-option',
          'a[href]',
          '.combo__trigger',
          '[aria-haspopup="listbox"]',
          '[aria-haspopup="menu"]',
        ].join(', ');

        const rawCands = explicitNodes
          ? explicitNodes
          : queryAllDeep(scopeRoot, findSelector, 1200);

        const orTerms = (containsText || '')
          .split('|')
          .map((t) => norm(t.trim()))
          .filter(Boolean);

        const scored: Array<{
          el: Element;
          score: number;
          kind: string;
          label: string;
          extra: string;
          state: string;
        }> = [];
        const seenFindEls = new Set<Element>();

        for (const cand of rawCands) {
          if (seenFindEls.has(cand)) continue;
          seenFindEls.add(cand);
          if (cand.id === '__levitate_som_host' || cand.closest('#__levitate_som_host')) continue;
          if (!isFileInput(cand) && !isVisible(cand)) continue;

          const tag = cand.tagName.toLowerCase();
          const role = cand.getAttribute('role') || '';
          const inpType = tag === 'input' ? ((cand as HTMLInputElement).type || 'text').toLowerCase() : '';
          const kind =
            tag === 'ng-select' || cand.closest('ng-select')
              ? 'ng-select'
              : inpType
                ? `input[${inpType}]`
                : role || tag;

          const ctrlLbl =
            tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'mat-select' || tag === 'ng-select' || role === 'combobox'
              ? getControlLabel(cand)
              : '';
          const aria = cleanText(cand.getAttribute('aria-label') || '');
          const titleA = cleanText(cand.getAttribute('title') || '');
          const ph = cleanText(cand.getAttribute('placeholder') || '');
          const nameA = cleanText(cand.getAttribute('name') || cand.id || '');
          const inner =
            tag === 'input' || tag === 'select' || tag === 'textarea'
              ? ''
              : cleanText(guard.textOf(cand)).slice(0, 120);

          let iconHint = '';
          const matIcon = cand.querySelector('mat-icon, .material-icons, .material-symbols-outlined');
          if (matIcon) iconHint = cleanText(matIcon.textContent || '');
          if (!iconHint) {
            const svgLbl = cand.querySelector('svg[aria-label], svg title');
            if (svgLbl) iconHint = cleanText(svgLbl.getAttribute('aria-label') || svgLbl.textContent || '');
          }
          if (!iconHint) {
            const iconEl = cand.querySelector('[class*="fa-"], [class*="lucide-"], [class*="bi-"]');
            if (iconEl) {
              const cls = Array.from(iconEl.classList).find((c) =>
                /^(?:fa|lucide|bi)-[a-z0-9-]+$/i.test(c)
              );
              if (cls) iconHint = cls.replace(/^(?:fa|lucide|bi)-/i, '');
            }
          }

          const primaryLbl = (ctrlLbl || aria || titleA || inner || ph || iconHint || nameA).slice(0, 100);
          if (!primaryLbl) continue;

          let extra = '';
          if (tag === 'a') {
            extra = extractPrimaryHref(cand);
          } else if ('value' in cand) {
            extra = cleanText(guard.valueOf(cand)).slice(0, 60);
          }

          const disabled =
            Boolean((cand as HTMLInputElement).disabled) ||
            cand.getAttribute('aria-disabled') === 'true';
          const state = disabled ? 'disabled' : 'ok';

          const fullBlob = norm(
            [kind, primaryLbl, ctrlLbl, aria, titleA, ph, nameA, inner, iconHint, extra]
              .filter(Boolean)
              .join(' ')
          );
          if (excludeText && matchesExpr(fullBlob, excludeText)) continue;

          let score = 0;
          if (orTerms.length === 0) {
            score = 10;
          } else {
            const lblNorm = norm(primaryLbl);
            const iconNorm = norm(iconHint);
            for (const term of orTerms) {
              let termScore = 0;
              if (lblNorm === term || iconNorm === term) termScore = 45;
              else if (lblNorm.startsWith(term)) termScore = 32;
              else if (lblNorm.includes(term) || (iconNorm && iconNorm.includes(term))) termScore = 22;
              else if (fullBlob.includes(term)) termScore = 14;
              else {
                const words = term.split(/\s+/).filter((w) => w.length >= 2);
                if (words.length >= 2) {
                  const hitWords = words.filter((w) => fullBlob.includes(w)).length;
                  if (hitWords === words.length) termScore = 20;
                  else if (hitWords > 0) termScore = Math.round((hitWords / words.length) * 10);
                }
              }
              if (termScore > score) score = termScore;
            }
          }
          if (score === 0) continue;

          if (
            cand.closest(
              '[role="dialog"], [aria-modal="true"], mat-dialog-container, .ant-modal, .MuiDialog-root, .modal.show'
            )
          ) {
            score += 10;
          } else if (cand.closest('main, [role="main"], form') && !cand.closest('nav, aside, footer')) {
            score += 4;
          }
          if (!disabled) score += 3;

          scored.push({ el: cand, score, kind, label: primaryLbl, extra, state });
        }

        scored.sort((a, b) => b.score - a.score);
        const capLimit = Math.min(itemLimit, 50);
        const safeStart = Math.min(itemOffset, scored.length);
        const rows: string[] = [
          assignRefs ? '# | ref | role | label | value/href | state' : '# | role | label | value/href | state',
        ];
        let returned = 0;
        let bytes = 0;
        let truncatedBySize = false;

        for (let i = safeStart; i < scored.length && returned < capLimit; i += 1) {
          const item = scored[i]!;
          const refId = assignRefs ? allocRef(item.el) : '';
          const cols = assignRefs
            ? [
                String(i + 1),
                refId,
                sanitizeCell(item.kind),
                sanitizeCell(item.label),
                sanitizeCell(item.extra),
                item.state,
              ]
            : [
                String(i + 1),
                sanitizeCell(item.kind),
                sanitizeCell(item.label),
                sanitizeCell(item.extra),
                item.state,
              ];
          const line = cols.join(' | ');
          if (returned > 0 && bytes + line.length + 1 > 6500) {
            truncatedBySize = true;
            break;
          }
          bytes += line.length + 1;
          rows.push(line);
          returned += 1;
        }

        const nextFindOffset = safeStart + returned;
        return {
          selectorError: undefined,
          url,
          title,
          modeUsed: 'find',
          detectedSelector: undefined,
          headers: undefined as string[] | undefined,
          fieldKeys: undefined as string[] | undefined,
          totalScanned: rawCands.length,
          totalMatched: scored.length,
          returned,
          offset: safeStart,
          hasMore: nextFindOffset < scored.length,
          nextOffset: nextFindOffset,
          truncatedBySize,
          rows,
          domMs: Math.round(performance.now() - t0),
          scannedNodes: walkedNodes,
          shadowRoots: docShadowRoots.length,
        };
      }

      let modeUsed: string = queryMode;
      let detectedSelector: string | undefined = selector || undefined;
      let headers: string[] | undefined;
      let candidateItems: Element[] = [];

      const findTableData = (root: Element): boolean => {
        const hit = detectTable(root);
        if (!hit) return false;
        candidateItems = hit.items;
        headers = hit.headers;
        detectedSelector = hit.detectedSelector;
        modeUsed = 'tables';
        return candidateItems.length > 0;
      };

      const findListData = (root: Element): boolean => {
        const hit = detectList(root);
        if (!hit) return false;
        candidateItems = hit.items;
        detectedSelector = hit.detectedSelector;
        modeUsed = 'lists';
        return true;
      };

      if (queryMode === 'inputs') {
        const inputSelector =
          'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], .combo__trigger, [aria-haspopup="listbox"], [aria-haspopup="menu"]';
        const nativeControlSubSelector =
          'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"]';
        let rawInputs: Element[] = [];
        if (explicitNodes) {
          if (
            explicitNodes.length === 1 &&
            explicitNodes[0] &&
            !explicitNodes[0].matches(inputSelector)
          ) {
            rawInputs = queryAllDeep(explicitNodes[0], inputSelector);
          } else {
            rawInputs = explicitNodes;
          }
        } else {
          rawInputs = queryAllDeep(scopeRoot, inputSelector);
        }
        candidateItems = rawInputs.filter((el) => {
          if (!isFileInput(el) && !isVisible(el)) return false;
          if (
            (el.classList.contains('combo__trigger') || el.hasAttribute('aria-haspopup')) &&
            el.querySelector(nativeControlSubSelector)
          ) {
            return false;
          }
          return true;
        });
        headers = ['tag', 'name', 'label', 'value', 'state'];
        detectedSelector = selector || inputSelector;
        modeUsed = 'inputs';
      } else if (queryMode === 'elements') {
        if (explicitNodes) {
          candidateItems = explicitNodes.filter((el) => isFileInput(el) || isVisible(el));
        } else {
          candidateItems = queryAllDeep(
            scopeRoot,
            'tr, li, article, [role="row"], [role="listitem"]'
          ).filter((el) => isVisible(el));
          detectedSelector = 'tr, li, article, [role="row"], [role="listitem"]';
        }
        modeUsed = 'elements';
      } else if (queryMode === 'tables') {
        findTableData(scopeRoot);
      } else if (queryMode === 'lists') {
        findListData(scopeRoot);
      } else {
        // Auto mode
        if (explicitNodes && explicitNodes.length >= 2) {
          candidateItems = explicitNodes.filter((el) => isFileInput(el) || isVisible(el));
          modeUsed = 'elements';
        } else {
          const foundTable = findTableData(scopeRoot);
          if (!foundTable) {
            const foundList = findListData(scopeRoot);
            if (!foundList) {
              candidateItems = queryAllDeep(
                scopeRoot,
                'tr, li, article, [role="row"], [role="listitem"]'
              ).filter((el) => isVisible(el));
              detectedSelector =
                selector || 'tr, li, article, [role="row"], [role="listitem"]';
              modeUsed = 'elements';
            }
          }
        }
      }

      const totalScanned = candidateItems.length;
      const matched: Array<{
        el: Element;
        index: number;
        text: string;
        cells?: string[];
        columns?: Record<string, string>;
        fields?: Record<string, string>;
        href?: string;
      }> = [];

      for (let i = 0; i < candidateItems.length; i += 1) {
        const el = candidateItems[i]!;
        let row: { text: string; cells?: string[]; columns?: Record<string, string>; href?: string };

        if (queryMode === 'inputs') {
          const info = formatInputRow(el);
          row = { text: info.text, cells: info.cells };
        } else {
          row = extractRowData(el, headers ?? null);
        }

        const customFields = fields ? extractFields(el, fields) : undefined;
        const fieldVals = customFields ? Object.values(customFields).join(' ') : '';
        const blobNorm = norm(`${row.text} ${fieldVals}`);

        if (!row.text && !fieldVals) continue;
        if (containsText && !matchesExpr(blobNorm, containsText)) continue;
        if (excludeText && matchesExpr(blobNorm, excludeText)) continue;

        matched.push({
          el,
          index: i + 1,
          text: row.text,
          cells: row.cells,
          columns: row.columns,
          fields: customFields && Object.keys(customFields).length > 0 ? customFields : undefined,
          href: row.href,
        });
      }

      const totalMatched = matched.length;
      const safeOffset = Math.min(itemOffset, totalMatched);
      const fieldKeys = fields ? Object.keys(fields) : undefined;
      const rows: string[] = [];
      let approxBytes = 0;
      let truncatedBySize = false;

      for (
        let i = safeOffset;
        i < matched.length && rows.length < itemLimit;
        i += 1
      ) {
        const m = matched[i]!;
        let refId = '';
        if (assignRefs) {
          const targetNode = queryMode === 'inputs' ? m.el : findPrimaryClickable(m.el);
          refId = allocRef(targetNode);
        }

        const cols: string[] = [String(m.index)];
        if (assignRefs) {
          cols.push(refId);
        }

        if (fieldKeys && fieldKeys.length > 0) {
          for (const k of fieldKeys) {
            cols.push(sanitizeCell(m.fields?.[k] || ''));
          }
        } else if (m.cells && m.cells.length > 0) {
          for (const c of m.cells) {
            cols.push(sanitizeCell(c));
          }
          if (modeUsed === 'lists' && m.href) {
            cols.push(`url=${sanitizeCell(m.href)}`);
          }
        } else {
          cols.push(sanitizeCell(m.text));
          if (modeUsed === 'lists' && m.href) {
            cols.push(`url=${sanitizeCell(m.href)}`);
          }
        }

        const line = cols.join(' | ');
        if (rows.length > 0 && approxBytes + line.length + 1 > 7000) {
          truncatedBySize = true;
          break;
        }
        approxBytes += line.length + 1;
        rows.push(line);
      }

      const nextOffset = safeOffset + rows.length;
      const hasMore = nextOffset < totalMatched;

      return {
        selectorError: undefined,
        url,
        title,
        modeUsed,
        detectedSelector,
        headers,
        fieldKeys,
        totalScanned,
        totalMatched,
        returned: rows.length,
        offset: safeOffset,
        hasMore,
        nextOffset,
        truncatedBySize,
        rows,
        domMs: Math.round(performance.now() - t0),
        scannedNodes: walkedNodes,
        shadowRoots: docShadowRoots.length,
      };
    },
    [
      mode,
      options.selector ?? null,
      options.containsText ?? null,
      options.excludeText ?? null,
      options.fields ?? null,
      includeRefs,
      limit,
      offset,
      maxItemChars,
    ]
  );
  if (!payload) {
    throw new Error('Failed to execute DOM query on tab.');
  }
  if (payload.selectorError) {
    throw new Error(payload.selectorError);
  }

  const metaParts = [
    `mode=${payload.modeUsed}`,
    payload.detectedSelector ? `selector=${payload.detectedSelector}` : '',
    `scanned=${payload.totalScanned}`,
    `matched=${payload.totalMatched}`,
    `returned=${payload.returned}`,
    `offset=${payload.offset}`,
    `hasMore=${payload.hasMore}`,
    `nextOffset=${payload.nextOffset}`,
    `truncatedBySize=${payload.truncatedBySize}`,
  ].filter(Boolean);

  const bodyLines = [metaParts.join(' ')];
  const colNames =
    payload.modeUsed === 'page_state'
      ? undefined
      : payload.fieldKeys && payload.fieldKeys.length > 0
        ? payload.fieldKeys
        : payload.headers;
  if (colNames && colNames.length > 0) {
    const prefixCols = includeRefs ? ['#', 'ref'] : ['#'];
    bodyLines.push(`Columns: ${[...prefixCols, ...colNames].join(' | ')}`);
  }
  for (const row of payload.rows) {
    bodyLines.push(row);
  }
  const structuredBody = bodyLines.join('\n');

  return {
    url: payload.url,
    title: payload.title,
    modeUsed: payload.modeUsed,
    detectedSelector: payload.detectedSelector,
    headers: payload.headers,
    totalScanned: payload.totalScanned,
    totalMatched: payload.totalMatched,
    returned: payload.returned,
    offset: payload.offset,
    hasMore: payload.hasMore,
    nextOffset: payload.nextOffset,
    truncatedBySize: payload.truncatedBySize,
    payload: new PageText(payload.url, payload.title, structuredBody),
    telemetry: {
      domMs: payload.domMs,
      scannedNodes: payload.scannedNodes,
      shadowRoots: payload.shadowRoots,
    },
  };
}

export async function inspectDomActionTargets(
  tabId: number,
  actions: DomActionStep[]
): Promise<InspectedActionTarget[]> {
  await assertTabInManagedGroup(tabId);
  const results = await runWithGuard(
    tabId,
    (steps: DomActionStep[]) => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (!guard) return 'levitate:guard-missing' as const;
      const w = window as unknown as { __agyRefs?: Map<string, Element> };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();

      const norm = (s: string): string =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

      const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

      const normalizeLocator = (
        rawSel?: string,
        rawTxt?: string
      ): { selector?: string; textMatch?: string } => {
        const sel = rawSel ? rawSel.trim() : '';
        const txt = rawTxt ? rawTxt.trim() : '';
        if (!sel) return { selector: undefined, textMatch: txt || undefined };
        const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
        if (textPrefix) {
          const extracted = (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
          return { selector: undefined, textMatch: txt || extracted || undefined };
        }
        const pseudoMatch =
          /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(sel);
        if (pseudoMatch) {
          const baseCss = (pseudoMatch[1] || '').trim();
          const extracted = (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
          return { selector: baseCss || undefined, textMatch: txt || extracted || undefined };
        }
        return { selector: sel, textMatch: txt || undefined };
      };

      const SKIP_SHADOW_TAGS = new Set([
        'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
      ]);

      const queryAllDeep = (
        root: Document | Element | ShadowRoot,
        sel: string,
        maxNodes = 2500,
        forceShadow = false
      ): Element[] => {
        const out: Element[] = [];
        const seen = new Set<Element>();
        const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
          for (const m of nodeRoot.querySelectorAll(sel)) {
            if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
              continue;
            }
            if (!seen.has(m)) {
              seen.add(m);
              out.push(m);
              if (out.length >= maxNodes) return true;
            }
          }
          return false;
        };
        if (addMatches(root)) return out;
        if (out.length > 0 && !forceShadow) return out;
        const shadowRoots: ShadowRoot[] = [];
        const seenSr = new Set<ShadowRoot>();
        let walked = 0;
        const walkShadows = (startNode: Node | null, depth: number) => {
          if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
          const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
              const e = node as Element;
              return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            },
          });
          let cur: Node | null = tw.currentNode;
          if (cur && cur.nodeType === Node.ELEMENT_NODE) {
            walked += 1;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
          while ((cur = tw.nextNode()) !== null) {
            walked += 1;
            if (walked >= 12000 || shadowRoots.length >= 60) break;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
        };
        walkShadows(root === document ? document.body || document.documentElement : root, 0);
        for (const sr of shadowRoots) {
          if (addMatches(sr)) return out;
        }
        return out;
      };

      const isFileInput = (el: Element): boolean =>
        el.tagName.toLowerCase() === 'input' &&
        ((el as HTMLInputElement).type || '').toLowerCase() === 'file';

      const isVisible = (el: Element): boolean => {
        if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) {
          return false;
        }
        if (isFileInput(el)) return true;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };

      const getElLabel = (el: Element): string => {
        const inputEl = el as HTMLInputElement;
        const isFormControl = el.matches(
          'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [role="textbox"], [contenteditable="true"]'
        );
        const readLiveLabelText = (node: Element): string => {
          if (!node.querySelector('input, select, textarea, button, option, mat-select')) {
            return cleanText((node as HTMLElement).innerText || node.textContent || '');
          }
          const parts: string[] = [];
          const walk = (n: Node) => {
            if (n.nodeType === Node.TEXT_NODE) {
              const t = cleanText(n.textContent || '');
              if (t) parts.push(t);
              return;
            }
            if (n.nodeType !== Node.ELEMENT_NODE) return;
            const elem = n as Element;
            if (elem.matches('input, select, textarea, button, option, mat-select, script, style')) {
              return;
            }
            for (const child of elem.childNodes) {
              walk(child);
            }
          };
          walk(node);
          return cleanText(parts.join(' '));
        };

        let lbl =
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          (isFormControl
              ? ''
              : (el as HTMLElement).innerText || (el.querySelector('textarea') ? '' : el.textContent) || '');
        if (!lbl) {
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            const rootNode = el.getRootNode() as Document | ShadowRoot;
            const parts = labelledBy
              .split(/\s+/)
              .map((id) => {
                const refNode =
                  (rootNode && typeof rootNode.querySelector === 'function'
                    ? rootNode.querySelector(`[id="${CSS.escape(id)}"]`)
                    : null) || document.getElementById(id);
                return refNode
                  ? cleanText((refNode as HTMLElement).innerText || refNode.textContent || '')
                  : '';
              })
              .filter(Boolean);
            if (parts.length > 0) lbl = parts.join(' ');
          }
        }
        if (!lbl && inputEl.id) {
          const rootNode = el.getRootNode() as Document | ShadowRoot;
          const associated =
            (rootNode && typeof rootNode.querySelector === 'function'
              ? rootNode.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`)
              : null) || document.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`);
          if (associated) lbl = readLiveLabelText(associated);
        }
        if (!lbl) {
          const wrapLbl = el.closest('label');
          if (wrapLbl) lbl = readLiveLabelText(wrapLbl);
        }
        if (!lbl) {
          const uiWrap = el.closest(
            '.ant-radio-wrapper, .ant-checkbox-wrapper, .ant-radio-button-wrapper, .MuiFormControlLabel-root, mat-radio-button, mat-checkbox, .form-check'
          );
          if (uiWrap && uiWrap !== el) {
            lbl = readLiveLabelText(uiWrap);
          }
        }
        if (!lbl) {
          const fieldBox = el.closest(
            'mat-form-field, .mat-form-field, .mat-mdc-form-field, .MuiFormControl-root, .ant-form-item, .form-group, .field'
          );
          if (fieldBox) {
            const fieldLbl = fieldBox.querySelector(
              'mat-label, .mat-mdc-floating-label, label, .label, [class*="label"]'
            );
            if (fieldLbl && fieldLbl !== el) {
              lbl = readLiveLabelText(fieldLbl);
            }
          }
        }
        lbl = cleanText(lbl);
        if (!lbl && isFormControl) {
          const typeAttr = (el.getAttribute('type') || '').toLowerCase();
          const roleAttr = (el.getAttribute('role') || '').toLowerCase();
          if (typeAttr === 'radio' || typeAttr === 'checkbox' || roleAttr === 'radio' || roleAttr === 'checkbox') {
            const row = el.closest('tr, [role="row"]');
            if (row) {
              const cells = Array.from(row.querySelectorAll('td, [role="cell"]'))
                .map((cell) => readLiveLabelText(cell))
                .filter(Boolean);
              if (cells.length > 0) {
                lbl = cleanText(cells.join(' · ')).slice(0, 80);
              }
            }
          }
        }
        if (!lbl && isFormControl) {
          const ctrlVal = cleanText('value' in el ? String(inputEl.value || '') : '');
          const isValidCand = (cand: string): boolean =>
            Boolean(cand) && cand.length <= 100 && (!ctrlVal || norm(cand) !== norm(ctrlVal));
          const controlSelector =
            'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [contenteditable="true"]';
          let prev = el.previousElementSibling;
          while (prev) {
            if (!prev.matches(controlSelector) && prev.querySelectorAll(controlSelector).length === 0) {
              const cand = readLiveLabelText(prev);
              if (isValidCand(cand)) {
                lbl = cand;
                break;
              }
            }
            prev = prev.previousElementSibling;
          }
          if (!lbl) {
            const inputName = el.getAttribute('name') || '';
            const inputTypeAttr = (el.getAttribute('type') || '').toLowerCase();
            let ancestor = el.parentElement;
            for (let depth = 0; depth < 3 && ancestor; depth += 1) {
              if (ancestor === document.body || ancestor === document.documentElement) break;
              const nestedCtrls = Array.from(ancestor.querySelectorAll(controlSelector)).filter((c) =>
                isVisible(c)
              );
              const singleControl = nestedCtrls.length <= 1;
              const singleRadioGroup =
                inputTypeAttr === 'radio' &&
                Boolean(inputName) &&
                nestedCtrls.length > 1 &&
                nestedCtrls.every(
                  (c) =>
                    c.tagName.toLowerCase() === 'input' &&
                    (c.getAttribute('type') || '').toLowerCase() === 'radio' &&
                    c.getAttribute('name') === inputName
                );
              if (!singleControl && !singleRadioGroup) break;
              for (const tagEl of ancestor.querySelectorAll(
                'label, legend, p, span, strong, b, h1, h2, h3, h4, h5, h6, div'
              )) {
                if (tagEl === el || el.contains(tagEl) || tagEl.contains(el)) continue;
                if (!(el.compareDocumentPosition(tagEl) & Node.DOCUMENT_POSITION_PRECEDING)) continue;
                const cand = readLiveLabelText(tagEl);
                if (isValidCand(cand)) {
                  lbl = cand;
                  break;
                }
              }
              if (!lbl) {
                const cand = readLiveLabelText(ancestor);
                if (isValidCand(cand)) lbl = cand;
              }
              if (lbl) break;
              ancestor = ancestor.parentElement;
            }
          }
        }
        if (!lbl) {
          lbl = el.getAttribute('name') || '';
        }
        return cleanText(lbl).slice(0, 100);
      };

      const resolveStepTarget = (rawStep: DomActionStep): Element | null => {
        if (rawStep.ref) {
          const refKey = rawStep.ref.trim();
          const refEl = refs.get(refKey);
          if (refEl && refEl.isConnected) return refEl;
          const redrawn = guard.recoverRef(refKey);
          if (redrawn) {
            refs.set(refKey, redrawn);
            return redrawn;
          }
        }
        const loc = normalizeLocator(rawStep.selector, rawStep.textMatch);
        if (loc.selector) {
          let matches: Element[] = [];
          try {
            matches = queryAllDeep(document, loc.selector);
          } catch {
            return null;
          }
          const visible = matches.filter((el) => isVisible(el));
          const pool = visible.length > 0 ? visible : matches;
          if (loc.textMatch) {
            const needle = norm(loc.textMatch);
            const filtered = pool.filter((el) => norm(getElLabel(el)).includes(needle));
            if (typeof rawStep.index === 'number') {
              return filtered[rawStep.index] || null;
            }
            const exact = filtered.find((el) => norm(getElLabel(el)) === needle);
            return exact || filtered[0] || null;
          }
          if (typeof rawStep.index === 'number') {
            return pool[rawStep.index] || null;
          }
          return pool[0] || null;
        }
        if (loc.textMatch) {
          const needle = norm(loc.textMatch);
          if (
            rawStep.action === 'fill' ||
            rawStep.action === 'clear' ||
            rawStep.action === 'select' ||
            rawStep.action === 'choose_option' ||
            rawStep.action === 'check' ||
            rawStep.action === 'blur'
          ) {
            for (const lbl of queryAllDeep(document, 'label, mat-label')) {
              if (!isVisible(lbl)) continue;
              const lTxt = norm(cleanText((lbl as HTMLElement).innerText || lbl.textContent || ''));
              if (lTxt === needle || lTxt.includes(needle)) {
                if (lbl.tagName.toLowerCase() === 'label') {
                  const ctrl = (lbl as HTMLLabelElement).control;
                  if (ctrl && ctrl.isConnected) return ctrl;
                  const nested = lbl.querySelector('input, select, textarea, mat-select');
                  if (nested) return nested;
                }
                const fieldBox = lbl.closest(
                  'mat-form-field, .mat-form-field, .mat-mdc-form-field, .form-group, .field'
                );
                if (fieldBox) {
                  const ctrls = fieldBox.querySelectorAll(
                    'input:not([type="hidden"]), select, textarea, mat-select, [role="combobox"], .combo__trigger, [aria-haspopup="listbox"], [aria-haspopup="menu"]'
                  );
                  if (ctrls.length === 1 && ctrls[0]) return ctrls[0];
                }
              }
            }
          }

            const findClickInInteractive = (forceShadow: boolean): Element | null => {
              const interactive = queryAllDeep(
                document,
                'input, textarea, select, mat-select, button, a[href], .combo__trigger, [aria-haspopup="listbox"], [aria-haspopup="menu"], [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [contenteditable="true"], [tabindex]:not([tabindex="-1"]), summary',
                2500,
                forceShadow
              ).filter((el) => isVisible(el));

              let bestEl: Element | null = null;
              let bestScore = 0;
              for (const el of interactive) {
                const tag = el.tagName.toLowerCase();
                const typeAttr = (el.getAttribute('type') || '').toLowerCase();
                const candidateTxt = norm(getElLabel(el));
                if (!candidateTxt) continue;

                let matchScore = 0;
                if (candidateTxt === needle) matchScore = 30;
                else if (candidateTxt.startsWith(needle)) matchScore = 20;
                else if (candidateTxt.includes(needle)) matchScore = 10;
                if (matchScore === 0) continue;

                if (
                  (rawStep.action === 'fill' ||
                    rawStep.action === 'type' ||
                    rawStep.action === 'clear' ||
                    rawStep.action === 'blur') &&
                  (tag === 'input' || tag === 'textarea' || el.getAttribute('contenteditable') === 'true')
                ) {
                  matchScore += 8;
                } else if (
                  (rawStep.action === 'select' || rawStep.action === 'choose_option') &&
                  (tag === 'select' ||
                    tag === 'mat-select' ||
                    el.getAttribute('role') === 'combobox' ||
                    el.classList.contains('combo__trigger') ||
                    el.hasAttribute('aria-haspopup') ||
                    tag === 'input')
                ) {
                  matchScore += 8;
                } else if (
                  rawStep.action === 'check' &&
                  (typeAttr === 'checkbox' || typeAttr === 'radio' || el.getAttribute('role') === 'checkbox')
                ) {
                  matchScore += 8;
                } else if (
                  rawStep.action === 'click' &&
                  (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button')
                ) {
                  matchScore += 5;
                }

                if (matchScore > bestScore) {
                  bestScore = matchScore;
                  bestEl = el;
                }
              }
              return bestEl;
            };
            const bestLight = findClickInInteractive(false);
            if (bestLight) return bestLight;
            const bestShadow = findClickInInteractive(true);
            if (bestShadow) return bestShadow;
            if (rawStep.action === 'click') {
              const broadSel =
                'label, li, [onclick], [class*="card"], [class*="option"], [class*="btn"], [class*="button"], [class*="item"], [class*="tab"], [class*="chip"], [class*="tile"], [class*="select"], div, span, p, h1, h2, h3, h4, h5, h6';
              const vw = Math.max(window.innerWidth || 0, 1);
              const vh = Math.max(window.innerHeight || 0, 1);
              const findFallbackClick = (forceShadow: boolean): Element | null => {
                let bestEl: Element | null = null;
                let bestScore = 0;
                for (const el of queryAllDeep(document, broadSel, 2000, forceShadow)) {
                  const tag = el.tagName.toLowerCase();
                  if (tag === 'body' || tag === 'html' || tag === 'main' || tag === 'section' || tag === 'form') {
                    continue;
                  }
                  if (!isVisible(el)) continue;
                  const rect = el.getBoundingClientRect();
                  if (rect.width > vw * 0.9 && rect.height > vh * 0.9) continue;
                  const rawTxt = cleanText(
                    el.getAttribute('aria-label') ||
                      el.getAttribute('title') ||
                      (el as HTMLElement).innerText ||
                      el.textContent ||
                      ''
                  );
                  if (!rawTxt || rawTxt.length > 220) continue;
                  const txt = norm(rawTxt);
                  let score =
                    txt === needle ? 30 : txt.startsWith(needle) ? 20 : txt.includes(needle) ? 10 : 0;
                  if (score === 0) continue;
                  let ptrBonus = 0;
                  try {
                    if (window.getComputedStyle(el).cursor === 'pointer') {
                      ptrBonus = 15;
                    } else if (
                      (el.parentElement && window.getComputedStyle(el.parentElement).cursor === 'pointer') ||
                      (el.parentElement?.parentElement &&
                        window.getComputedStyle(el.parentElement.parentElement).cursor === 'pointer')
                    ) {
                      ptrBonus = 8;
                    }
                  } catch {}
                  score += ptrBonus;
                  if (tag === 'label' || tag === 'li' || el.hasAttribute('onclick')) score += 6;
                  if (
                    el.classList.contains('ant-radio-wrapper') ||
                    el.classList.contains('ant-checkbox-wrapper') ||
                    el.classList.contains('ant-radio-button-wrapper') ||
                    el.classList.contains('ant-segmented-item') ||
                    el.classList.contains('ant-tabs-tab') ||
                    el.classList.contains('ant-picker-cell-in-view')
                  ) {
                    score += 10;
                  }
                  if (
                    (tag === 'th' || Boolean(el.closest('thead')) || /^h[1-6]$/.test(tag)) &&
                    ptrBonus === 0
                  ) {
                    score -= 15;
                  }
                  if (rawTxt.length <= needle.length + 12) score += 5;
                  for (const child of el.children) {
                    if (!isVisible(child)) continue;
                    const cTxt = norm(cleanText((child as HTMLElement).innerText || child.textContent || ''));
                    if (cTxt && cTxt.includes(needle)) {
                      score -= 12;
                      break;
                    }
                  }
                  if (score > bestScore) {
                    bestScore = score;
                    bestEl = el;
                  }
                }
                return bestEl;
              };
              const fbLight = findFallbackClick(false);
              if (fbLight) return fbLight;
              const fbShadow = findFallbackClick(true);
              if (fbShadow) return fbShadow;
            }
          }
          return null;
        };

      return steps.map((step, index) => {
        if (step.action === 'wait') {
          return {
            index,
            found: true,
            action: step.action,
            label: step.textMatch || step.selector || (step.ms ? `${step.ms}ms` : 'wait'),
          };
        }
        const el = resolveStepTarget(step);
        if (!el) {
          return {
            index,
            found: false,
            action: step.action,
          };
        }
        return {
          index,
          found: true,
          action: step.action,
          label: getElLabel(el) || step.textMatch || step.selector || step.ref,
          target: guard.inspectStep(el, step),
        };
      });
    },
    [actions.map(asFill)]
  );

  return results || [];
}

export async function armWindowPrintGuard(tabId: number, durationMs = 2000): Promise<void> {
  await assertTabInManagedGroup(tabId);
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (ttlMs: number) => {
      const w = window as unknown as {
        print: () => void;
        __agyPrintGuard?: {
          orig: () => void;
          blocked: number;
          timerId: number;
        };
      };
      if (w.__agyPrintGuard) {
        clearTimeout(w.__agyPrintGuard.timerId);
        w.__agyPrintGuard.blocked = 0;
      } else {
        const orig = w.print.bind(w);
        w.__agyPrintGuard = { orig, blocked: 0, timerId: 0 };
        w.print = () => {
          if (w.__agyPrintGuard) {
            w.__agyPrintGuard.blocked += 1;
          }
        };
      }
      w.__agyPrintGuard.timerId = window.setTimeout(() => {
        if (w.__agyPrintGuard) {
          w.print = w.__agyPrintGuard.orig;
          delete w.__agyPrintGuard;
        }
      }, ttlMs);
    },
    args: [durationMs],
  });
}

export async function consumeWindowPrintGuard(tabId: number): Promise<boolean> {
  try {
    await assertTabInManagedGroup(tabId);
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const w = window as unknown as {
          print: () => void;
          __agyPrintGuard?: {
            orig: () => void;
            blocked: number;
            timerId: number;
          };
        };
        const g = w.__agyPrintGuard;
        if (!g) return false;
        clearTimeout(g.timerId);
        const blocked = g.blocked > 0;
        w.print = g.orig;
        delete w.__agyPrintGuard;
        return blocked;
      },
    });
    return Boolean(res[0]?.result);
  } catch {
    return false;
  }
}

/**
 * Page probe for smart waits (self-contained for MV3): installs, once per document, a
 * MutationObserver recording the latest DOM mutation in `window.__levitateMut` (ignoring
 * Levitate's own overlay/cursor), and reports that time, readyState and whether a visible
 * busy indicator (spinner/progress) is on screen.
 */
function smartWaitProbe(): { last: number; readyState: string; busy: boolean } {
  const w = window as unknown as { __levitateMut?: { last: number } };
  if (!w.__levitateMut) {
    // A fresh document (first batch on this page, or a navigation happened) counts as a change.
    const state = { last: Date.now() };
    w.__levitateMut = state;
    const isOverlay = (n: Node | null): boolean => {
      if (!n) return false;
      const el = n.nodeType === 1 ? (n as Element) : n.parentElement;
      return Boolean(el && el.closest && el.closest('#__levitate_overlay_host'));
    };
    new MutationObserver((records) => {
      for (const r of records) {
        if (isOverlay(r.target)) continue;
        if (r.type === 'childList') {
          const nodes = [...Array.from(r.addedNodes), ...Array.from(r.removedNodes)];
          if (nodes.length > 0 && nodes.every((n) => (n as Element).id === '__levitate_overlay_host' || isOverlay(n))) {
            continue;
          }
        }
        state.last = Date.now();
        return;
      }
    }).observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  }
  const BUSY =
    '[aria-busy="true"],[role="progressbar"],.spinner,.loading,.loader,.MuiCircularProgress-root,.mat-progress-spinner,.mat-mdc-progress-spinner,.ngx-spinner-overlay,.blockUI';
  let busy = false;
  const nodes = document.querySelectorAll(BUSY);
  for (let i = 0; i < nodes.length && i < 30; i += 1) {
    const el = nodes[i] as HTMLElement;
    if (el.closest('#__levitate_overlay_host')) continue;
    const r = el.getBoundingClientRect();
    if (r.width >= 14 && r.height >= 14) {
      const st = getComputedStyle(el);
      if (st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0') {
        busy = true;
        break;
      }
    }
  }
  return { last: w.__levitateMut.last, readyState: document.readyState, busy };
}

export async function runSmartWaitProbe(
  tabId: number
): Promise<{ last: number; readyState: string; busy: boolean } | null> {
  // Tab outside the group or on a blocked domain in the middle of the wait: no script runs on it.
  const allowed = await assertTabInManagedGroup(tabId).then(
    () => true,
    () => false
  );
  if (!allowed) return null;
  const res = await chrome.scripting
    .executeScript({ target: { tabId }, func: smartWaitProbe })
    .catch(() => null);
  return (res?.[0]?.result as { last: number; readyState: string; busy: boolean } | undefined) ?? null;
}

/**
 * Smart "wait ms": sleeps at most `maxMs`, but returns early when, after `sinceTs` (start of the previous
 * step), the page changed (DOM mutation or network request) and then went quiet for QUIET_MS: no request in
 * flight, no DOM mutation, no visible spinner, document not loading. If nothing changed it waits the full
 * `maxMs`, exactly like a fixed sleep, so slow responses that have not touched the page yet are never cut
 * short. Polled from the background, so a click that navigates mid-wait cannot hang it.
 */
export type SmartWaitReason = 'settled' | 'no_change' | 'inflight' | 'busy' | 'mutating';

export async function smartWait(
  tabId: number,
  maxMs: number,
  sinceTs: number,
  isStopped: () => boolean = () => false
): Promise<{ waitedMs: number; early: boolean; reason: SmartWaitReason }> {
  const QUIET_MS = 220;
  const MIN_MS = Math.min(maxMs, 100);
  const startedAt = Date.now();
  let lastSeenChange = 0;
  let lastBlockReason: SmartWaitReason = 'no_change';
  while (true) {
    const now = Date.now();
    const elapsed = now - startedAt;
    if (elapsed >= maxMs || isStopped()) return { waitedMs: elapsed, early: false, reason: lastBlockReason };

    const probe = await runSmartWaitProbe(tabId);
    const net = getTabNetworkState(tabId);
    const cdpLife = getTabCdpLifecycle(tabId);
    // Probe failure means the frame is being swapped (navigation): that is a change.
    const domLast = probe ? probe.last : Date.now();
    const cdpIdleSinceStep = cdpLife.attached && cdpLife.lastNetworkIdleAt >= sinceTs;
    lastSeenChange = Math.max(
      lastSeenChange,
      domLast,
      net.lastActivityAt,
      cdpIdleSinceStep ? cdpLife.lastNetworkIdleAt : 0
    );
    const changed = lastSeenChange >= sinceTs;
    const effectiveQuietMs = cdpIdleSinceStep ? 140 : QUIET_MS;
    const t = Date.now();
    if (!changed) {
      lastBlockReason = 'no_change';
    } else if (net.inflight > 0) {
      lastBlockReason = 'inflight';
    } else if (!probe || probe.readyState === 'loading' || probe.busy) {
      lastBlockReason = 'busy';
    } else if (t - lastSeenChange < effectiveQuietMs) {
      lastBlockReason = 'mutating';
    }
    if (
      t - startedAt >= MIN_MS &&
      changed &&
      net.inflight === 0 &&
      t - lastSeenChange >= effectiveQuietMs &&
      probe !== null &&
      probe.readyState !== 'loading' &&
      !probe.busy
    ) {
      return { waitedMs: t - startedAt, early: true, reason: 'settled' };
    }
    const remaining = maxMs - (Date.now() - startedAt);
    if (remaining <= 0) return { waitedMs: Date.now() - startedAt, early: false, reason: lastBlockReason };
    await new Promise((r) => setTimeout(r, Math.min(60, remaining)));
  }
}

export interface ClickTarget {
  /** Already known labels of the target, besides those the page shows at the click point. */
  labels?: string[];
  /** Click by coordinate: after approval, the point must still be over the same target. */
  fixedPoint?: boolean;
}

/** Accessible name to judge a click. In a link only the beginning counts, as in the page guard. */
export const axClickLabel = (entry: { name: string; role: string }): string =>
  entry.role === 'link' ? entry.name.slice(0, 120) : entry.name;

/** A list that has not appeared in the DOM by then, in ms, is looked for through the accessibility tree. */
const HIDDEN_LIST_MS = 600;

/** To find and judge the field, `set_date` is a `fill`. */
const asFill = (step: DomActionStep): DomActionStep => (step.action === 'set_date' ? { ...step, action: 'fill' } : step);

export interface DomActionBatchOptions {
  fastMode?: boolean;
  cdpTypeFn?: (params: {
    text: string;
    clearFirst?: boolean;
    charByChar?: boolean;
    pressEnter?: boolean;
    pressTab?: boolean;
    /** Known labels of the field, besides those the page shows (e.g.: accessible name). */
    labels?: string[];
  }) => Promise<void>;
  cdpPressKeyFn?: (
    key: string,
    modifiers?: Array<'ctrl' | 'alt' | 'shift' | 'meta'>
  ) => Promise<void>;
  resolveAxRefFn?: (ref: string) => AxBackendEntry | undefined;
  cdpScrollAndQuadBackendNodeFn?: (
    backendNodeId: number
  ) => Promise<{ found: boolean; x?: number; y?: number }>;
  cdpFocusBackendNodeFn?: (backendNodeId: number) => Promise<boolean>;
  /** Looks through the accessibility tree for the option the DOM does not show. */
  findHiddenOptionFn?: (wanted: string, optionIndex?: number) => Promise<HiddenOption>;
  guard?: ActionGuard;
  /** The person pressed Stop after this call started. */
  isStopped?: () => boolean;
  /** Step `index` is about to start; `done` are the previous ones. A redone step notifies again. */
  onStep?: (index: number, done: readonly ExecutedActionStep[]) => void;
}

export async function executeDomActionBatch(
  tabId: number,
  actions: DomActionStep[],
  stopOnError = true,
  realClickFn?: (
    x: number,
    y: number,
    button?: 'left' | 'right',
    clickCount?: number,
    known?: ClickTarget
    // false: approval had to be requested, and the step has to find the target again.
  ) => Promise<boolean>,
  resolveCoordsFn?: (
    rawX: number,
    rawY: number,
    coordSpace?: 'css' | 'normalized_1000' | 'image_px'
  ) => Promise<{ x: number; y: number }>,
  options?: DomActionBatchOptions
): Promise<DomActionBatchResult> {
  const fastMode = Boolean(options?.fastMode);
  const cdpTypeFn = options?.cdpTypeFn;
  const cdpPressKeyFn = options?.cdpPressKeyFn;
  await assertTabInManagedGroup(tabId);
  const hasSmartWaitStep = actions.some(
    (s) =>
      s.action === 'wait' &&
      Boolean(s.ms) &&
      !s.exact &&
      !s.selector &&
      !s.textMatch &&
      !s.waitForGone &&
      !s.waitForEnabled &&
      !s.download
  );
  if (hasSmartWaitStep) {
    await runSmartWaitProbe(tabId); // installs the mutation tracker for this document
  }
  // Start time of the latest non-wait step; smart waits look for changes after it.
  let prevStepStartedAt = Date.now();
  const batchStartedAt = prevStepStartedAt;
  let acted = false;

  const stepResults: ExecutedActionStep[] = [];
  let lastCoords: { x: number; y: number } | undefined;
  let allOk = true;
  let cdpMsTotal = 0;
  let waitedMsTotal = 0;
  let waitEarlyCount = 0;
  let waitTimeoutCount = 0;
  let lastWaitReason: SmartWaitReason | undefined;
  let autoMaskFallbacks = 0;
  let backendFastPath = 0;
  const guard = options?.guard;
  // Denied, no answer or tab switched during the request: the batch stops here.
  let refused: ActionRefused['code'] | undefined;
  /**
   * The guard did not allow it. Asks for approval and returns 'retry': the target is looked for again. Or
   * gives with the mouse the allowed click that only it can give, and returns 'clicked'.
   */
  const settleBlocked = async (
    by: ActionGuard,
    action: string,
    labels: string[]
  ): Promise<'retry' | 'clicked'> => {
    const reason = await takeBlocked(tabId).catch(() => null);
    if (reason && 'mouse' in reason && !reason.mouse) {
      throw new Error('The target is covered or out of view, so it was not clicked. Read the page and try again.');
    }
    if (reason && 'mouse' in reason && reason.mouse && realClickFn) {
      const cdpT0 = Date.now();
      const { x, y } = reason.mouse;
      const clicked = await realClickFn(x, y, 'left', 1, { labels }).finally(() => {
        cdpMsTotal += Date.now() - cdpT0;
      });
      if (!clicked) return 'retry';
      await new Promise((r) => setTimeout(r, fastMode ? 25 : 60));
      return 'clicked';
    }
    if (!reason || 'mouse' in reason) {
      throw new Error('The target changed right before the action. Read the page and try again.');
    }
    await by.ask(reason, action);
    return 'retry';
  };
  /** Removes focus from whatever has it: the Enter that came before may have redrawn the field. */
  const blurFocused = async (): Promise<void> => {
    await chrome.scripting
      .executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => {
          let el = document.activeElement;
          while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
          (el as HTMLElement | null)?.blur?.();
        },
      })
      .catch(() => {});
  };
  /** Removes from the target the mark that links the check to the action. */
  const clearActMarker = async (marker: string): Promise<void> => {
    await chrome.scripting
      .executeScript({
        target: { tabId },
        func: (actMarker: string) => {
          const direct = document.querySelector(`[data-levitate-act="${actMarker}"]`);
          if (direct) {
            direct.removeAttribute('data-levitate-act');
            return;
          }
          const tw = document.createTreeWalker(
            document.body || document.documentElement,
            NodeFilter.SHOW_ELEMENT
          );
          let cur: Node | null = tw.currentNode;
          let count = 0;
          while (cur && count < 12000) {
            count += 1;
            const sr = (cur as Element).shadowRoot;
            if (sr && (cur as Element).id !== '__levitate_overlay_host') {
              const hit = sr.querySelector(`[data-levitate-act="${actMarker}"]`);
              if (hit) {
                hit.removeAttribute('data-levitate-act');
                return;
              }
            }
            cur = tw.nextNode();
          }
        },
        args: [marker],
      })
      .catch(() => {});
  };
  const dateNotTaken = (iso: string, shown: string): string =>
    `The field did not take ${iso}: it shows "${fromPage(shown)}". Try "fill" with the text it expects.`;
  /**
   * Which date the field ended up with. Right after being written it is always there, and the component may
   * still refuse it and put the old one back: it only counts if it is still the same a little later.
   */
  const waitForDate = async (iso: string, written?: string): Promise<{ ok: boolean; shown: string }> => {
    let held = false;
    for (let tries = 0; ; tries += 1) {
      const read = await readDateField(tabId, iso, written);
      if ('error' in read) throw new Error(read.error);
      if ((read.ok && held) || tries >= 6) return read;
      held = read.ok;
      await new Promise((r) => setTimeout(r, read.ok ? 150 : 60));
    }
  };
  /** Opens the field's calendar, goes to the month and picks the day. Each click is judged by the guard. */
  const pickInCalendar = async (iso: string, field: { x?: number; y?: number; label?: string }): Promise<string> => {
    if (!realClickFn) throw new Error('Real mouse clicks are unavailable.');
    const click = async (x: number, y: number, label: string): Promise<boolean> => {
      if (isStopped()) throw new ActionRefused('STOPPED', STOPPED);
      const cdpT0 = Date.now();
      return realClickFn(x, y, 'left', 1, { labels: [label] }).finally(() => {
        cdpMsTotal += Date.now() - cdpT0;
      });
    };
    /** Reads the calendar until it appears, or changes month. */
    const look = async (waitMs: number, except?: string) => {
      for (const until = Date.now() + waitMs; ; ) {
        const next = await nextCalendarStep(tabId, iso);
        if (next && ('error' in next || next.shown !== except)) return next;
        if (Date.now() >= until) return null;
        await new Promise((r) => setTimeout(r, 40));
      }
    };
    let next = await look(0);
    // An approval request in the middle makes the click repeat: hence the slack in the limit.
    for (let clicks = 0; clicks < 45; clicks += 1) {
      if (!next) {
        if (clicks > 2 || field.x === undefined || field.y === undefined) break;
        await click(field.x, field.y, field.label ?? '');
        next = await look(1500);
        continue;
      }
      if ('error' in next) throw new Error(next.error);
      const clicked = await click(next.x, next.y, next.label);
      if (clicked && next.kind === 'day') {
        const left = await waitForDate(iso);
        if (!left.ok) throw new Error(dateNotTaken(iso, left.shown));
        return left.shown;
      }
      const { shown }: { shown: string } = next;
      next = await look(1500, clicked ? shown : undefined);
      if (!next) throw new Error(`The calendar did not leave ${shown}.`);
    }
    throw new Error('No new calendar opened for this field. If one was already open, close it and try again, or read the page and use "click".');
  };
  // choose_option step whose list is already open: restarts by choosing, without clicking the control
  // again, which would close it.
  let listOpenAt = -1;
  const isStopped = options?.isStopped ?? (() => false);
  const errorText = (thrown: unknown): string => {
    const err = isStopped() && !(thrown instanceof ActionRefused) ? new ActionRefused('STOPPED', STOPPED) : thrown;
    if (err instanceof ActionRefused) refused = err.code;
    return err instanceof Error ? err.message : String(err);
  };
  /** Ends the batch at this step if the person pressed Stop. */
  const halt = (index: number, action: DomActionStep['action']): boolean => {
    if (!isStopped()) return false;
    allOk = false;
    stepResults.push({ index, action, ok: false, error: errorText(null) });
    return true;
  };

  for (let i = 0; i < actions.length; i += 1) {
    const given = actions[i]!;
    // A date is a fill: finds the field, judges and writes by the same path as "fill".
    let step = asFill(given);
    if (i > 0) {
      // The previous step may have navigated to a blocked domain, or the person may have removed the tab
      // from the group: check at each step and end the batch, even with stopOnError=false.
      const refusal = await assertTabInManagedGroup(tabId).then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : String(err))
      );
      if (refusal !== null) {
        allOk = false;
        stepResults.push({ index: i, action: given.action, ok: false, error: refusal });
        break;
      }
    }
    if (halt(i, step.action)) break;
    options?.onStep?.(i, stepResults);
    if (step.action !== 'wait') {
      prevStepStartedAt = Date.now();
      if (!acted) ignoreLongOpenRequests(tabId, batchStartedAt);
      acted = true;
    }

    if (step.action === 'wait') {
      if (step.download) {
        const timeoutMs = Math.min(15000, Math.max(500, step.timeoutMs ?? 10000));
        const waitStart = Date.now();
        const dlRes = await waitForDownload(prevStepStartedAt - 500, timeoutMs, isStopped);
        waitedMsTotal += Date.now() - waitStart;
        if (halt(i, 'wait')) break;
        if (!dlRes.ok) {
          waitTimeoutCount += 1;
          allOk = false;
          stepResults.push({
            index: i,
            action: 'wait',
            ok: false,
            label: 'download',
            error: dlRes.error || 'Download wait failed.',
          });
          if (stopOnError) break;
        } else {
          stepResults.push({
            index: i,
            action: 'wait',
            ok: true,
            label: dlRes.download?.filename || 'download',
            value: dlRes.download,
          });
        }
        continue;
      }

      if (
        step.ms &&
        !step.selector &&
        !step.textMatch &&
        !step.waitForGone &&
        !step.waitForEnabled
      ) {
        if (step.exact) {
          const endAt = Date.now() + step.ms;
          while (!isStopped() && Date.now() < endAt) {
            await new Promise((r) => setTimeout(r, Math.min(100, endAt - Date.now())));
          }
          if (halt(i, 'wait')) break;
          waitedMsTotal += step.ms;
          stepResults.push({
            index: i,
            action: 'wait',
            ok: true,
            label: `${step.ms}ms`,
            value: `waited ${step.ms}ms (exact)`,
          });
          continue;
        }
        const waited = await smartWait(tabId, step.ms, prevStepStartedAt, isStopped);
        waitedMsTotal += waited.waitedMs;
        if (halt(i, 'wait')) break;
        lastWaitReason = waited.reason;
        if (waited.early) waitEarlyCount += 1;
        stepResults.push({
          index: i,
          action: 'wait',
          ok: true,
          label: `${step.ms}ms`,
          value: waited.early
            ? `page settled after ${waited.waitedMs}ms (max ${step.ms}ms)`
            : `waited ${waited.waitedMs}ms`,
        });
        continue;
      }

      const timeoutMs = Math.min(15000, Math.max(100, step.timeoutMs ?? 5000));
      const condWaitStart = Date.now();
      const deadline = Date.now() + timeoutMs;
      let matchedLabel: string | undefined;
      let waitErr: string | undefined;
      const waitGone = Boolean(step.waitForGone);
      const waitEnabled = Boolean(step.waitForEnabled);

      while (!isStopped()) {
        const probe = await chrome.scripting.executeScript({
          target: { tabId },
          func: (
            rawSel: string | null,
            rawTxt: string | null,
            forGone: boolean,
            forEnabled: boolean,
            refKey: string | null
          ) => {
            const w = window as unknown as GuardedWindow & { __agyRefs?: Map<string, Element> };
            const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();
            const norm = (s: string): string =>
              s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
            const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

            let sel = rawSel ? rawSel.trim() : '';
            let txt = rawTxt ? rawTxt.trim() : '';
            if (sel) {
              const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
              if (textPrefix) {
                txt = txt || (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
                sel = '';
              } else {
                const pseudoMatch =
                  /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(
                    sel
                  );
                if (pseudoMatch) {
                  sel = (pseudoMatch[1] || '').trim();
                  txt = txt || (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
                }
              }
            }

            const SKIP_SHADOW_TAGS = new Set([
              'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
            ]);
            const queryAllDeep = (
              root: Document | Element | ShadowRoot,
              qSel: string,
              maxNodes = 1000,
              forceShadow = false
            ): Element[] => {
              const out: Element[] = [];
              const seen = new Set<Element>();
              const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
                for (const m of nodeRoot.querySelectorAll(qSel)) {
                  if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
                    continue;
                  }
                  if (!seen.has(m)) {
                    seen.add(m);
                    out.push(m);
                    if (out.length >= maxNodes) return true;
                  }
                }
                return false;
              };
              if (addMatches(root)) return out;
              if (out.length > 0 && !forceShadow) return out;
              const shadowRoots: ShadowRoot[] = [];
              const seenSr = new Set<ShadowRoot>();
              let walked = 0;
              const walkShadows = (startNode: Node | null, depth: number) => {
                if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
                const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
                  acceptNode(node) {
                    const e = node as Element;
                    return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                      ? NodeFilter.FILTER_REJECT
                      : NodeFilter.FILTER_ACCEPT;
                  },
                });
                let cur: Node | null = tw.currentNode;
                if (cur && cur.nodeType === Node.ELEMENT_NODE) {
                  walked += 1;
                  const sr = (cur as Element).shadowRoot;
                  if (sr && !seenSr.has(sr)) {
                    seenSr.add(sr);
                    shadowRoots.push(sr);
                    walkShadows(sr, depth + 1);
                  }
                }
                while ((cur = tw.nextNode()) !== null) {
                  walked += 1;
                  if (walked >= 12000 || shadowRoots.length >= 60) break;
                  const sr = (cur as Element).shadowRoot;
                  if (sr && !seenSr.has(sr)) {
                    seenSr.add(sr);
                    shadowRoots.push(sr);
                    walkShadows(sr, depth + 1);
                  }
                }
              };
              walkShadows(root === document ? document.body || document.documentElement : root, 0);
              for (const sr of shadowRoots) {
                if (addMatches(sr)) return out;
              }
              return out;
            };

            const isVisible = (el: Element): boolean => {
              if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) {
                return false;
              }
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) return false;
              const style = window.getComputedStyle(el);
              return style.visibility !== 'hidden' && style.display !== 'none';
            };

            const isElementEnabled = (el: Element): boolean => {
              if ((el as HTMLButtonElement).disabled) return false;
              if (el.getAttribute('aria-disabled') === 'true') return false;
              if (el.classList.contains('disabled') || el.classList.contains('mat-button-disabled')) {
                return false;
              }
              return true;
            };

            if (forEnabled) {
              let target: Element | null = null;
              if (refKey) {
                const rEl = refs.get(refKey.trim());
                target =
                  rEl && rEl.isConnected && isVisible(rEl)
                    ? rEl
                    : (w.__levitateGuard?.recoverRef(refKey.trim()) ?? null);
              }
              if (!target && sel) {
                let nodes: Element[];
                try {
                  nodes = queryAllDeep(document, sel);
                } catch {
                  return {
                    matched: false,
                    selectorError: `Invalid CSS selector "${rawSel}". Use standard CSS in "selector" and plain text in "textMatch".`,
                  };
                }
                const visible = nodes.filter((el) => isVisible(el));
                target = txt
                  ? visible.find((el) =>
                      norm(
                        cleanText(
                          el.getAttribute('aria-label') ||
                            (el as HTMLElement).innerText ||
                            el.textContent ||
                            ''
                        )
                      ).includes(norm(txt))
                    ) || null
                  : visible[0] || null;
              }
              if (!target && txt) {
                const needle = norm(txt);
                const cands = queryAllDeep(
                  document,
                  'button, input, select, textarea, mat-select, [role="button"], [role="combobox"], a, [tabindex]',
                  400
                ).filter((el) => isVisible(el));
                target =
                  cands.find((el) =>
                    norm(
                      cleanText(
                        el.getAttribute('aria-label') ||
                          el.getAttribute('placeholder') ||
                          (el as HTMLElement).innerText ||
                          el.textContent ||
                          el.getAttribute('name') ||
                          ''
                      )
                    ).includes(needle)
                  ) || null;
              }
              if (target && isVisible(target) && isElementEnabled(target)) {
                return { matched: true, label: rawTxt || rawSel || refKey || 'enabled' };
              }
              return { matched: false };
            }

            if (sel) {
              let nodes: Element[];
              try {
                nodes = queryAllDeep(document, sel);
              } catch {
                return {
                  matched: false,
                  selectorError: `Invalid CSS selector "${rawSel}". Use standard CSS in "selector" and plain text in "textMatch" (do not use :has-text or :contains).`,
                };
              }
              const visible = nodes.filter((el) => isVisible(el));
              if (txt) {
                const needle = norm(txt);
                const hit = visible.find((el) =>
                  norm(cleanText((el as HTMLElement).innerText || el.textContent || '')).includes(
                    needle
                  )
                );
                if (forGone) {
                  return hit ? { matched: false } : { matched: true, label: txt || rawSel || 'gone' };
                }
                return hit
                  ? {
                      matched: true,
                      // The text of a <textarea> is its content, which may be a secret.
                      label:
                        hit.tagName === 'TEXTAREA' || hit.querySelector('textarea')
                          ? txt
                          : cleanText((hit as HTMLElement).innerText || hit.textContent || '').slice(0, 80),
                    }
                  : { matched: false };
              }
              if (forGone) {
                return visible.length === 0
                  ? { matched: true, label: `${sel} (gone)` }
                  : { matched: false };
              }
              return visible.length > 0
                ? { matched: true, label: sel }
                : { matched: false };
            }

            if (txt) {
              const needle = norm(txt);
              const bodyNorm = norm(document.body?.innerText || '');
              const bodyHit = bodyNorm.includes(needle);
              if (forGone) {
                if (!bodyHit) {
                  return { matched: true, label: `${txt} (gone)` };
                }
                return { matched: false };
              }
              if (bodyHit) {
                return { matched: true, label: txt };
              }
              const shadowEls = queryAllDeep(document, '*', 800);
              const hit = shadowEls.find(
                (el) =>
                  isVisible(el) &&
                  norm(cleanText((el as HTMLElement).innerText || el.textContent || '')).includes(
                    needle
                  )
              );
              return hit ? { matched: true, label: txt } : { matched: false };
            }

            return { matched: true };
          },
          args: [
            step.selector ?? null,
            step.textMatch ?? null,
            waitGone,
            waitEnabled,
            step.ref ?? null,
          ],
        });

        const res = probe[0]?.result;
        if (res?.selectorError) {
          waitErr = res.selectorError;
          break;
        }
        if (res?.matched) {
          matchedLabel = res.label || step.textMatch || step.selector || step.ref || 'ready';
          break;
        }
        if (Date.now() >= deadline) {
          const targetDesc = step.selector || step.textMatch || step.ref || 'condition';
          waitErr = waitGone
            ? `Wait timed out after ${timeoutMs}ms waiting for ${targetDesc} to disappear.`
            : waitEnabled
              ? `Wait timed out after ${timeoutMs}ms waiting for ${targetDesc} to become enabled.`
              : `Wait timed out after ${timeoutMs}ms waiting for ${targetDesc}.`;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }

      waitedMsTotal += Date.now() - condWaitStart;
      if (halt(i, 'wait')) break;
      if (waitErr) {
        waitTimeoutCount += 1;
        allOk = false;
        stepResults.push({
          index: i,
          action: 'wait',
          ok: false,
          label: step.textMatch || step.selector || step.ref || 'wait',
          error: waitErr,
        });
        if (stopOnError) break;
      } else {
        stepResults.push({
          index: i,
          action: 'wait',
          ok: true,
          label: matchedLabel,
          value: matchedLabel,
        });
      }
      continue;
    }

    // Fast-path C++ CDP execution for Accessibility Tree refs (ax*)
    const axEntry =
      step.ref && options?.resolveAxRefFn ? options.resolveAxRefFn(step.ref) : undefined;
    if (
      axEntry &&
      options?.cdpScrollAndQuadBackendNodeFn &&
      (step.action === 'click' ||
        step.action === 'check' ||
        step.action === 'scroll_into_view' ||
        step.action === 'focus' ||
        step.action === 'type' ||
        step.action === 'fill' ||
        step.action === 'clear' ||
        step.action === 'press_key')
    ) {
      try {
        const cdpT0 = Date.now();
        const box = await options.cdpScrollAndQuadBackendNodeFn(axEntry.backendNodeId);
        if (!box.found && step.action !== 'focus' && step.action !== 'type' && step.action !== 'fill') {
          throw new Error(`AX ref "${step.ref}" (${fromPage(axEntry.name || axEntry.role)}) has no visible layout box.`);
        }
        if (typeof box.x === 'number' && typeof box.y === 'number') {
          lastCoords = { x: box.x, y: box.y };
          void animateVirtualCursor(tabId, box.x, box.y, step.action === 'click' ? 'click' : 'type');
        }
        if (step.action === 'scroll_into_view') {
          cdpMsTotal += Date.now() - cdpT0;
          backendFastPath += 1;
          stepResults.push({ index: i, action: given.action, ok: true, label: axEntry.name || step.ref });
          continue;
        }
        if (step.action === 'focus') {
          await options.cdpFocusBackendNodeFn?.(axEntry.backendNodeId);
          cdpMsTotal += Date.now() - cdpT0;
          backendFastPath += 1;
          stepResults.push({ index: i, action: given.action, ok: true, label: axEntry.name || step.ref });
          continue;
        }
        if (step.action === 'click' || step.action === 'check') {
          if (!realClickFn || typeof box.x !== 'number' || typeof box.y !== 'number') {
            throw new Error('CDP click unavailable for ax* ref.');
          }
          await armWindowPrintGuard(tabId, 2000).catch(() => {});
          const clicked = await realClickFn(
            box.x,
            box.y,
            step.button ?? 'left',
            step.clickCount ?? 1,
            { labels: [axClickLabel(axEntry)] }
          );
          cdpMsTotal += Date.now() - cdpT0;
          if (clicked) await new Promise((r) => setTimeout(r, fastMode ? 25 : 60));
          await consumeWindowPrintGuard(tabId).catch(() => false);
          if (!clicked) {
            i -= 1;
            continue;
          }
          backendFastPath += 1;
          stepResults.push({
            index: i,
            action: given.action,
            ok: true,
            label: axEntry.name || step.ref,
            value: `cdpBackendNode(${axEntry.role})`,
          });
          continue;
        }
        if (step.action === 'press_key') {
          await options.cdpFocusBackendNodeFn?.(axEntry.backendNodeId);
          if (!cdpPressKeyFn || !step.key) throw new Error('CDP press_key unavailable.');
          await cdpPressKeyFn(step.key, step.modifiers ?? []);
          cdpMsTotal += Date.now() - cdpT0;
          backendFastPath += 1;
          stepResults.push({
            index: i,
            action: 'press_key',
            ok: true,
            label: axEntry.name || step.ref,
            value: step.key,
          });
          continue;
        }
        if (step.action === 'type' || step.action === 'fill' || step.action === 'clear') {
          if (!cdpTypeFn) throw new Error('CDP type handler unavailable for ax* ref.');
          const focused = await options.cdpFocusBackendNodeFn?.(axEntry.backendNodeId);
          if (!focused && typeof box.x === 'number' && typeof box.y === 'number' && realClickFn) {
            await realClickFn(box.x, box.y, 'left', 1, { labels: [axClickLabel(axEntry)] });
          }
          await cdpTypeFn({
            text: step.action === 'clear' ? '' : (step.value ?? ''),
            clearFirst: step.action === 'clear' || step.action === 'fill' || Boolean(step.clearFirst),
            charByChar: Boolean(step.charByChar),
            pressEnter: Boolean(step.pressEnter),
            pressTab: Boolean(step.pressTab),
            labels: [axEntry.name],
          });
          cdpMsTotal += Date.now() - cdpT0;
          backendFastPath += 1;
          stepResults.push({
            index: i,
            action: given.action,
            ok: true,
            label: axEntry.name || step.ref,
          });
          continue;
        }
      } catch (err) {
        allOk = false;
        stepResults.push({
          index: i,
          action: given.action,
          ok: false,
          label: axEntry.name || step.ref,
          error: errorText(err),
        });
        if (refused || stopOnError) break;
        continue;
      }
    }

    if (
      (step.action === 'press_key' || step.action === 'type') &&
      !step.ref &&
      !step.selector &&
      !step.textMatch
    ) {
      try {
        const cdpT0 = Date.now();
        if (step.action === 'press_key') {
          if (!cdpPressKeyFn || !step.key) {
            throw new Error('CDP press_key handler is unavailable.');
          }
          await cdpPressKeyFn(step.key, step.modifiers ?? []);
          cdpMsTotal += Date.now() - cdpT0;
          stepResults.push({
            index: i,
            action: 'press_key',
            ok: true,
            label: step.key,
            value: step.modifiers?.length ? `${step.modifiers.join('+')}+${step.key}` : step.key,
          });
        } else {
          if (!cdpTypeFn) {
            throw new Error('CDP type handler is unavailable.');
          }
          await cdpTypeFn({
            text: step.value ?? '',
            clearFirst: step.clearFirst,
            charByChar: step.charByChar,
            pressEnter: step.pressEnter,
            pressTab: step.pressTab,
          });
          cdpMsTotal += Date.now() - cdpT0;
          stepResults.push({
            index: i,
            action: 'type',
            ok: true,
            label: 'focused element',
          });
        }
      } catch (err) {
        allOk = false;
        stepResults.push({
          index: i,
          action: given.action,
          ok: false,
          error: errorText(err),
        });
        if (refused || stopOnError) break;
      }
      continue;
    }

    if (
      step.action === 'click' &&
      typeof step.x === 'number' &&
      typeof step.y === 'number' &&
      !step.ref &&
      !step.selector &&
      !step.textMatch
    ) {
      if (!realClickFn) {
        allOk = false;
        stepResults.push({
          index: i,
          action: 'click',
          ok: false,
          error: 'Trusted CDP click handler is unavailable for coordinate click.',
        });
        if (stopOnError) break;
        continue;
      }
      const coords = resolveCoordsFn
        ? await resolveCoordsFn(step.x, step.y, step.coordSpace)
        : { x: Math.round(step.x), y: Math.round(step.y) };
      lastCoords = coords;
      try {
        const hit = (
          await underPill(tabId, coords.x, coords.y, () =>
            inspectPointElement(tabId, coords.x, coords.y, false)
          )
        )?.hit;
        const cursorDurationMs = await animateVirtualCursor(tabId, coords.x, coords.y, 'click');
        await armWindowPrintGuard(tabId, 2000).catch(() => {});
        const lead = fastMode ? 0 : Math.max(0, cursorDurationMs - 20);
        if (lead > 0) await new Promise((r) => setTimeout(r, lead));
        const cdpT0 = Date.now();
        const clicked = await realClickFn(
          coords.x,
          coords.y,
          step.button ?? 'left',
          step.clickCount ?? 1,
          { fixedPoint: true }
        );
        cdpMsTotal += Date.now() - cdpT0;
        if (clicked) await new Promise((r) => setTimeout(r, fastMode ? 25 : 60));
        const blockedPrint = await consumeWindowPrintGuard(tabId);
        if (!clicked) {
          i -= 1;
          continue;
        }
        stepResults.push({
          index: i,
          action: 'click',
          ok: true,
          label: hit ? `(${coords.x}, ${coords.y}) -> ${hit}` : `(${coords.x}, ${coords.y})`,
          value: blockedPrint
            ? 'realClick (blocked native window.print() dialog to prevent tab freeze)'
            : 'realClick',
        });
      } catch (err) {
        await consumeWindowPrintGuard(tabId).catch(() => {});
        allOk = false;
        stepResults.push({
          index: i,
          action: 'click',
          ok: false,
          label: `(${coords.x}, ${coords.y})`,
          error: errorText(err),
        });
        if (refused || stopOnError) break;
      }
      continue;
    }

    const marker = crypto.randomUUID();
    // Name of the event with which the step asks the guard for permission right before activating the
    // element. It does not go in any attribute: the page does not see it. Empty in Turbo: nothing to check.
    const guardToken = guard?.active ? `lev-${crypto.randomUUID()}` : '';
    const approvedTargets = guard?.approved ?? [];

    const notice: [string, number, number] = [
      texts.step.now({ kind: domActionKind(given.action) })[0],
      i + 1,
      actions.length,
    ];

    // 1. Resolve target in ISOLATED world (has access to __agyRefs) & tag it ephemereally
    const runPrep = async () => {
      return await runWithGuard(
        tabId,
        (
          stepArg: DomActionStep,
          actMarker: string,
          isFastMode: boolean,
          verifyToken: string,
          approved: string[],
          notice: [what: string, index: number, total: number]
        ) => {
        if (Object.hasOwn(window, '__levitateOverlay')) (window as unknown as OverlayWindow).__levitateOverlay?.__levSay(...notice);
        const guard = (window as unknown as GuardedWindow).__levitateGuard;
        // In Turbo, steps that read no value do not wait for the guard.
        const needsGuard =
          Boolean(verifyToken) || !/^(?:click|check|focus|scroll_into_view)$/.test(stepArg.action);
        if (needsGuard && !guard) return 'levitate:guard-missing' as const;
        const w = window as unknown as { __agyRefs?: Map<string, Element> };
        const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();

        const norm = (s: string): string =>
          s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

        const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

        const normalizeLocator = (
          rawSel?: string,
          rawTxt?: string
        ): { selector?: string; textMatch?: string } => {
          const sel = rawSel ? rawSel.trim() : '';
          const txt = rawTxt ? rawTxt.trim() : '';
          if (!sel) return { selector: undefined, textMatch: txt || undefined };
          const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
          if (textPrefix) {
            const extracted = (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
            return { selector: undefined, textMatch: txt || extracted || undefined };
          }
          const pseudoMatch =
            /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(
              sel
            );
          if (pseudoMatch) {
            const baseCss = (pseudoMatch[1] || '').trim();
            const extracted = (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
            return { selector: baseCss || undefined, textMatch: txt || extracted || undefined };
          }
          return { selector: sel, textMatch: txt || undefined };
        };

        const SKIP_SHADOW_TAGS = new Set([
          'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
        ]);

        const queryAllDeep = (
          root: Document | Element | ShadowRoot,
          sel: string,
          maxNodes = 2500,
          forceShadow = false
        ): Element[] => {
          const out: Element[] = [];
          const seen = new Set<Element>();
          const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
            for (const m of nodeRoot.querySelectorAll(sel)) {
              if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
                continue;
              }
              if (!seen.has(m)) {
                seen.add(m);
                out.push(m);
                if (out.length >= maxNodes) return true;
              }
            }
            return false;
          };
          if (addMatches(root)) return out;
          if (out.length > 0 && !forceShadow) return out;
          const shadowRoots: ShadowRoot[] = [];
          const seenSr = new Set<ShadowRoot>();
          let walked = 0;
          const walkShadows = (startNode: Node | null, depth: number) => {
            if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
            const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
              acceptNode(node) {
                const e = node as Element;
                return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                  ? NodeFilter.FILTER_REJECT
                  : NodeFilter.FILTER_ACCEPT;
              },
            });
            let cur: Node | null = tw.currentNode;
            if (cur && cur.nodeType === Node.ELEMENT_NODE) {
              walked += 1;
              const sr = (cur as Element).shadowRoot;
              if (sr && !seenSr.has(sr)) {
                seenSr.add(sr);
                shadowRoots.push(sr);
                walkShadows(sr, depth + 1);
              }
            }
            while ((cur = tw.nextNode()) !== null) {
              walked += 1;
              if (walked >= 12000 || shadowRoots.length >= 60) break;
              const sr = (cur as Element).shadowRoot;
              if (sr && !seenSr.has(sr)) {
                seenSr.add(sr);
                shadowRoots.push(sr);
                walkShadows(sr, depth + 1);
              }
            }
          };
          walkShadows(root === document ? document.body || document.documentElement : root, 0);
          for (const sr of shadowRoots) {
            if (addMatches(sr)) return out;
          }
          return out;
        };

        const isFileInput = (el: Element): boolean =>
          el.tagName.toLowerCase() === 'input' &&
          ((el as HTMLInputElement).type || '').toLowerCase() === 'file';

        const isVisible = (el: Element): boolean => {
          if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) {
            return false;
          }
          if (isFileInput(el)) return true;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.visibility !== 'hidden' && style.display !== 'none';
        };

        const getElLabel = (el: Element): string => {
          const inputEl = el as HTMLInputElement;
          const isFormControl = el.matches(
            'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [role="textbox"], [contenteditable="true"]'
          );
          const readLiveLabelText = (node: Element): string => {
            if (!node.querySelector('input, select, textarea, button, option, mat-select')) {
              return cleanText((node as HTMLElement).innerText || node.textContent || '');
            }
            const parts: string[] = [];
            const walk = (n: Node) => {
              if (n.nodeType === Node.TEXT_NODE) {
                const t = cleanText(n.textContent || '');
                if (t) parts.push(t);
                return;
              }
              if (n.nodeType !== Node.ELEMENT_NODE) return;
              const elem = n as Element;
              if (elem.matches('input, select, textarea, button, option, mat-select, script, style')) {
                return;
              }
              for (const child of elem.childNodes) {
                walk(child);
              }
            };
            walk(node);
            return cleanText(parts.join(' '));
          };

          let lbl =
            el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            el.getAttribute('title') ||
            (isFormControl
              ? ''
              : (el as HTMLElement).innerText || (el.querySelector('textarea') ? '' : el.textContent) || '');
          if (!lbl) {
            const labelledBy = el.getAttribute('aria-labelledby');
            if (labelledBy) {
              const rootNode = el.getRootNode() as Document | ShadowRoot;
              const parts = labelledBy
                .split(/\s+/)
                .map((id) => {
                  const refNode =
                    (rootNode && typeof rootNode.querySelector === 'function'
                      ? rootNode.querySelector(`[id="${CSS.escape(id)}"]`)
                      : null) || document.getElementById(id);
                  return refNode
                    ? cleanText((refNode as HTMLElement).innerText || refNode.textContent || '')
                    : '';
                })
                .filter(Boolean);
              if (parts.length > 0) lbl = parts.join(' ');
            }
          }
          if (!lbl && inputEl.id) {
            const rootNode = el.getRootNode() as Document | ShadowRoot;
            const associated =
              (rootNode && typeof rootNode.querySelector === 'function'
                ? rootNode.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`)
                : null) || document.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`);
            if (associated) lbl = readLiveLabelText(associated);
          }
          if (!lbl) {
            const wrapLbl = el.closest('label');
            if (wrapLbl) lbl = readLiveLabelText(wrapLbl);
          }
          if (!lbl) {
            const uiWrap = el.closest(
              '.ant-radio-wrapper, .ant-checkbox-wrapper, .ant-radio-button-wrapper, .MuiFormControlLabel-root, mat-radio-button, mat-checkbox, .form-check'
            );
            if (uiWrap && uiWrap !== el) {
              lbl = readLiveLabelText(uiWrap);
            }
          }
          if (!lbl) {
            const fieldBox = el.closest(
              'mat-form-field, .mat-form-field, .mat-mdc-form-field, .MuiFormControl-root, .ant-form-item, .form-group, .field'
            );
            if (fieldBox) {
              const fieldLbl = fieldBox.querySelector(
                'mat-label, .mat-mdc-floating-label, label, .label, [class*="label"]'
              );
              if (fieldLbl && fieldLbl !== el) {
                lbl = readLiveLabelText(fieldLbl);
              }
            }
          }
          lbl = cleanText(lbl);
          if (!lbl && isFormControl) {
            const typeAttr = (el.getAttribute('type') || '').toLowerCase();
            const roleAttr = (el.getAttribute('role') || '').toLowerCase();
            if (typeAttr === 'radio' || typeAttr === 'checkbox' || roleAttr === 'radio' || roleAttr === 'checkbox') {
              const row = el.closest('tr, [role="row"]');
              if (row) {
                const cells = Array.from(row.querySelectorAll('td, [role="cell"]'))
                  .map((cell) => readLiveLabelText(cell))
                  .filter(Boolean);
                if (cells.length > 0) {
                  lbl = cleanText(cells.join(' · ')).slice(0, 80);
                }
              }
            }
          }
          if (!lbl && isFormControl) {
            const ctrlVal = cleanText('value' in el ? String(inputEl.value || '') : '');
            const isValidCand = (cand: string): boolean =>
              Boolean(cand) && cand.length <= 100 && (!ctrlVal || norm(cand) !== norm(ctrlVal));
            const controlSelector =
              'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [contenteditable="true"]';
            let prev = el.previousElementSibling;
            while (prev) {
              if (!prev.matches(controlSelector) && prev.querySelectorAll(controlSelector).length === 0) {
                const cand = readLiveLabelText(prev);
                if (isValidCand(cand)) {
                  lbl = cand;
                  break;
                }
              }
              prev = prev.previousElementSibling;
            }
            if (!lbl) {
              const inputName = el.getAttribute('name') || '';
              const inputTypeAttr = (el.getAttribute('type') || '').toLowerCase();
              let ancestor = el.parentElement;
              for (let depth = 0; depth < 3 && ancestor; depth += 1) {
                if (ancestor === document.body || ancestor === document.documentElement) break;
                const nestedCtrls = Array.from(ancestor.querySelectorAll(controlSelector)).filter((c) =>
                  isVisible(c)
                );
                const singleControl = nestedCtrls.length <= 1;
                const singleRadioGroup =
                  inputTypeAttr === 'radio' &&
                  Boolean(inputName) &&
                  nestedCtrls.length > 1 &&
                  nestedCtrls.every(
                    (c) =>
                      c.tagName.toLowerCase() === 'input' &&
                      (c.getAttribute('type') || '').toLowerCase() === 'radio' &&
                      c.getAttribute('name') === inputName
                  );
                if (!singleControl && !singleRadioGroup) break;
                for (const tagEl of ancestor.querySelectorAll(
                  'label, legend, p, span, strong, b, h1, h2, h3, h4, h5, h6, div'
                )) {
                  if (tagEl === el || el.contains(tagEl) || tagEl.contains(el)) continue;
                  if (!(el.compareDocumentPosition(tagEl) & Node.DOCUMENT_POSITION_PRECEDING)) continue;
                  const cand = readLiveLabelText(tagEl);
                  if (isValidCand(cand)) {
                    lbl = cand;
                    break;
                  }
                }
                if (!lbl) {
                  const cand = readLiveLabelText(ancestor);
                  if (isValidCand(cand)) lbl = cand;
                }
                if (lbl) break;
                ancestor = ancestor.parentElement;
              }
            }
          }
          if (!lbl) {
            lbl = el.getAttribute('name') || '';
          }
          return cleanText(lbl).slice(0, 100);
        };

        let invalidSelError: string | undefined;

        const resolveTarget = (): Element | null => {
          if (stepArg.ref) {
            const refKey = stepArg.ref.trim();
            const refEl = refs.get(refKey);
            if (refEl && refEl.isConnected) return refEl;
            const redrawn = guard?.recoverRef(refKey);
            if (redrawn) {
              refs.set(refKey, redrawn);
              return redrawn;
            }
          }
          const loc = normalizeLocator(stepArg.selector, stepArg.textMatch);
          if (loc.selector) {
            let matches: Element[] = [];
            try {
              matches = queryAllDeep(document, loc.selector);
            } catch {
              invalidSelError = `Invalid CSS selector "${stepArg.selector}". Use standard CSS in "selector" and plain text in "textMatch" (do not use :has-text or :contains).`;
              return null;
            }
            const visible = matches.filter((el) => isVisible(el));
            const pool = visible.length > 0 ? visible : matches;
            if (loc.textMatch) {
              const needle = norm(loc.textMatch);
              const filtered = pool.filter((el) => norm(getElLabel(el)).includes(needle));
              if (typeof stepArg.index === 'number') {
                return filtered[stepArg.index] || null;
              }
              const exact = filtered.find((el) => norm(getElLabel(el)) === needle);
              return exact || filtered[0] || null;
            }
            if (typeof stepArg.index === 'number') {
              return pool[stepArg.index] || null;
            }
            return pool[0] || null;
          }
          if (loc.textMatch) {
            const needle = norm(loc.textMatch);
            if (
              stepArg.action === 'fill' ||
              stepArg.action === 'type' ||
              stepArg.action === 'clear' ||
              stepArg.action === 'select' ||
              stepArg.action === 'choose_option' ||
              stepArg.action === 'check' ||
              stepArg.action === 'blur'
            ) {
              for (const lbl of queryAllDeep(document, 'label, mat-label')) {
                if (!isVisible(lbl)) continue;
                const lTxt = norm(cleanText((lbl as HTMLElement).innerText || lbl.textContent || ''));
                if (lTxt === needle || lTxt.includes(needle)) {
                  if (lbl.tagName.toLowerCase() === 'label') {
                    const ctrl = (lbl as HTMLLabelElement).control;
                    if (ctrl && ctrl.isConnected) return ctrl;
                    const nested = lbl.querySelector('input, select, textarea, mat-select');
                    if (nested) return nested;
                  }
                  const fieldBox = lbl.closest(
                    'mat-form-field, .mat-form-field, .mat-mdc-form-field, .form-group, .field'
                  );
                  if (fieldBox) {
                    const ctrls = fieldBox.querySelectorAll(
                      'input:not([type="hidden"]), select, textarea, mat-select, [role="combobox"], .combo__trigger, [aria-haspopup="listbox"], [aria-haspopup="menu"]'
                    );
                    if (ctrls.length === 1 && ctrls[0]) return ctrls[0];
                  }
                }
              }
            }

            const extractElSearchTokens = (el: Element): string => {
              const primary = getElLabel(el);
              const aria = cleanText(el.getAttribute('aria-label') || '');
              const titleA = cleanText(el.getAttribute('title') || '');
              const inner = el.matches('input, select, textarea')
                ? ''
                : cleanText((el as HTMLElement).innerText || el.textContent || '');
              const matIcon = el.querySelector('mat-icon, .material-icons, .material-symbols-outlined');
              const iconTxt = matIcon ? cleanText(matIcon.textContent || '') : '';
              const iconEl = el.querySelector('[class*="fa-"], [class*="lucide-"], [class*="bi-"]');
              let iconCls = '';
              if (iconEl) {
                const hitCls = Array.from(iconEl.classList).find((c) =>
                  /^(?:fa|lucide|bi)-[a-z0-9-]+$/i.test(c)
                );
                if (hitCls) iconCls = hitCls.replace(/^(?:fa|lucide|bi)-/i, '');
              }
              return cleanText([primary, aria, titleA, inner, iconTxt, iconCls].filter(Boolean).join(' '));
            };

            const findBestInInteractive = (forceShadow: boolean): Element | null => {
              const interactive = queryAllDeep(
                document,
                'input, textarea, select, mat-select, ng-select, button, a[href], .combo__trigger, [aria-haspopup="listbox"], [aria-haspopup="menu"], [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], .ant-radio-wrapper, .ant-checkbox-wrapper, .ant-radio-button-wrapper, .ant-segmented-item, .ant-tabs-tab, [contenteditable="true"], [tabindex]:not([tabindex="-1"]), summary',
                2500,
                forceShadow
              ).filter((el) => isVisible(el));

              let bestEl: Element | null = null;
              let bestScore = 0;
              for (const el of interactive) {
                const tag = el.tagName.toLowerCase();
                const typeAttr = (el.getAttribute('type') || '').toLowerCase();
                const roleAttr = (el.getAttribute('role') || '').toLowerCase();
                const candidateTxt = norm(getElLabel(el));
                const fullBlob = norm(extractElSearchTokens(el));
                if (!candidateTxt && !fullBlob) continue;

                let matchScore = 0;
                if (candidateTxt === needle) matchScore = 30;
                else if (candidateTxt && candidateTxt.startsWith(needle)) matchScore = 20;
                else if (candidateTxt && candidateTxt.includes(needle)) matchScore = 10;
                else if (fullBlob === needle) matchScore = 26;
                else if (fullBlob.includes(needle)) matchScore = 12;
                if (matchScore === 0) continue;

                if (
                  (stepArg.action === 'fill' ||
                    stepArg.action === 'type' ||
                    stepArg.action === 'clear' ||
                    stepArg.action === 'blur') &&
                  (tag === 'input' || tag === 'textarea' || el.getAttribute('contenteditable') === 'true')
                ) {
                  matchScore += 8;
                } else if (
                  (stepArg.action === 'select' || stepArg.action === 'choose_option') &&
                  (tag === 'select' ||
                    tag === 'mat-select' ||
                    roleAttr === 'combobox' ||
                    el.classList.contains('combo__trigger') ||
                    el.hasAttribute('aria-haspopup') ||
                    tag === 'input')
                ) {
                  matchScore += 8;
                } else if (
                  stepArg.action === 'check' &&
                  (typeAttr === 'checkbox' || typeAttr === 'radio' || roleAttr === 'checkbox' || roleAttr === 'radio')
                ) {
                  matchScore += 8;
                } else if (stepArg.action === 'click') {
                  if (
                    tag === 'button' ||
                    tag === 'a' ||
                    tag === 'input' ||
                    tag === 'label' ||
                    roleAttr === 'button' ||
                    roleAttr === 'radio' ||
                    roleAttr === 'checkbox' ||
                    roleAttr === 'tab' ||
                    el.classList.contains('ant-radio-wrapper') ||
                    el.classList.contains('ant-checkbox-wrapper') ||
                    el.classList.contains('ant-radio-button-wrapper') ||
                    el.classList.contains('ant-segmented-item') ||
                    el.classList.contains('ant-tabs-tab')
                  ) {
                    matchScore += 10;
                  } else if (
                    (tag === 'th' || /^h[1-6]$/.test(tag)) &&
                    roleAttr !== 'button' &&
                    roleAttr !== 'tab'
                  ) {
                    matchScore -= 10;
                  }
                }

                if (matchScore > bestScore) {
                  bestScore = matchScore;
                  bestEl = el;
                }
              }
              return bestEl;
            };
            const bestLight = findBestInInteractive(false);
            if (bestLight) return bestLight;
            const bestShadow = findBestInInteractive(true);
            if (bestShadow) return bestShadow;
            if (
              stepArg.action === 'click' &&
              (needle === 'close' || needle === 'fechar' || needle === 'x')
            ) {
              const modalCloseSelectors = [
                '[role="dialog"] [mat-dialog-close]',
                'mat-dialog-container [mat-dialog-close]',
                '[role="dialog"] button[aria-label*="close" i]',
                '[role="dialog"] button[aria-label*="fechar" i]',
                '.ant-modal-close',
                '.MuiDialog-root button[aria-label*="close" i]',
                '.modal.show .btn-close',
                '.modal.show button.close',
                '[role="dialog"] button.close',
                '[aria-modal="true"] button[class*="close" i]',
              ].join(', ');
              const closeHit = queryAllDeep(document, modalCloseSelectors, 20).find((c) =>
                isVisible(c)
              );
              if (closeHit) return closeHit;
            }
            if (stepArg.action === 'click' || stepArg.action === 'scroll_into_view') {
              const broadSel =
                stepArg.action === 'scroll_into_view'
                  ? 'h1, h2, h3, h4, h5, h6, section, article, header, [class*="title"], [class*="heading"], [class*="header"], [class*="card"], label, li, div, span, p'
                  : 'label, li, [onclick], [class*="card"], [class*="option"], [class*="btn"], [class*="button"], [class*="item"], [class*="tab"], [class*="chip"], [class*="tile"], [class*="select"], div, span, p, h1, h2, h3, h4, h5, h6';
              const vw = Math.max(window.innerWidth || 0, 1);
              const vh = Math.max(window.innerHeight || 0, 1);
              const findFallbackClick = (forceShadow: boolean): Element | null => {
                let bestEl: Element | null = null;
                let bestScore = 0;
                for (const el of queryAllDeep(document, broadSel, 2000, forceShadow)) {
                  const tag = el.tagName.toLowerCase();
                  if (
                    tag === 'body' ||
                    tag === 'html' ||
                    (stepArg.action === 'click' && (tag === 'main' || tag === 'section' || tag === 'form'))
                  ) {
                    continue;
                  }
                  if (!isVisible(el)) continue;
                  const rect = el.getBoundingClientRect();
                  if (rect.width > vw * 0.9 && rect.height > vh * 0.9) continue;
                  const rawTxt = cleanText(
                    el.getAttribute('aria-label') ||
                      el.getAttribute('title') ||
                      (el as HTMLElement).innerText ||
                      el.textContent ||
                      ''
                  );
                  if (!rawTxt || rawTxt.length > 220) continue;
                  const txt = norm(rawTxt);
                  let score =
                    txt === needle ? 30 : txt.startsWith(needle) ? 20 : txt.includes(needle) ? 10 : 0;
                  if (score === 0) continue;
                  let ptrBonus = 0;
                  if (stepArg.action === 'click') {
                    try {
                      if (window.getComputedStyle(el).cursor === 'pointer') {
                        ptrBonus = 15;
                      } else if (
                        (el.parentElement &&
                          window.getComputedStyle(el.parentElement).cursor === 'pointer') ||
                        (el.parentElement?.parentElement &&
                          window.getComputedStyle(el.parentElement.parentElement).cursor ===
                            'pointer')
                      ) {
                        ptrBonus = 8;
                      }
                    } catch {}
                    score += ptrBonus;
                    if (tag === 'label' || tag === 'li' || el.hasAttribute('onclick')) score += 6;
                    if (
                      el.classList.contains('ant-radio-wrapper') ||
                      el.classList.contains('ant-checkbox-wrapper') ||
                      el.classList.contains('ant-radio-button-wrapper') ||
                      el.classList.contains('ant-segmented-item') ||
                      el.classList.contains('ant-tabs-tab') ||
                      el.classList.contains('ant-picker-cell-in-view')
                    ) {
                      score += 10;
                    }
                    if (
                      (tag === 'th' || Boolean(el.closest('thead')) || /^h[1-6]$/.test(tag)) &&
                      ptrBonus === 0
                    ) {
                      score -= 15;
                    }
                  } else if (/^h[1-6]$/.test(tag)) {
                    score += 10;
                  }
                  if (rawTxt.length <= needle.length + 12) score += 5;
                  for (const child of el.children) {
                    if (!isVisible(child)) continue;
                    const cTxt = norm(
                      cleanText((child as HTMLElement).innerText || child.textContent || '')
                    );
                    if (cTxt && cTxt.includes(needle)) {
                      score -= 12;
                      break;
                    }
                  }
                  if (score > bestScore) {
                    bestScore = score;
                    bestEl = el;
                  }
                }
                return bestEl;
              };
              const fbLight = findFallbackClick(false);
              if (fbLight) return fbLight;
              const fbShadow = findFallbackClick(true);
              if (fbShadow) return fbShadow;
            }
          }
          return null;
        };

        const el = resolveTarget();
        if (!el) {
          return {
            found: false as const,
            selectorError: Boolean(invalidSelError),
            error:
              invalidSelError ||
              `Target not found (${stepArg.ref || stepArg.selector || stepArg.textMatch || 'unspecified'}).`,
          };
        }

        if (!isFileInput(el)) {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        }
        if (verifyToken) {
          guard?.arm(verifyToken, stepArg, approved);
          // Judges right here, in the isolated world, where the page cannot reach the answer. The real
          // mouse and CDP typing are judged on the spot, by whoever sends them.
          const judged = /^(?:click|check|fill|clear|select|choose_option)$/.test(stepArg.action);
          const byMouse = stepArg.action === 'click' && stepArg.realClick;
          if (judged && !byMouse && !guard?.allows(el, stepArg.action === 'click' ? 'look' : 'step')) {
            return { found: true as const, blocked: true as const, label: getElLabel(el) };
          }
        }
        el.setAttribute('data-levitate-act', actMarker);
        if (stepArg.action === 'fill') guard?.holdDateField(el);
        const rect = el.getBoundingClientRect();
        const hasCoords = rect.width > 0 && rect.height > 0;
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        let cursorLeadMs = 0;

        const isInteractiveCursorStep =
          stepArg.action === 'click' ||
          stepArg.action === 'fill' ||
          stepArg.action === 'type' ||
          stepArg.action === 'clear' ||
          stepArg.action === 'select' ||
          stepArg.action === 'choose_option' ||
          stepArg.action === 'check' ||
          stepArg.action === 'focus' ||
          stepArg.action === 'scroll_into_view';

        if (hasCoords && isInteractiveCursorStep) {
          const host = Object.hasOwn(window, '__levitateOverlay') ? (window as unknown as OverlayWindow).__levitateOverlay : undefined;
          if (host) {
            const withRipple = !/^(?:type|focus|scroll_into_view)$/.test(stepArg.action);
            const durationMs = host.__levPoint(x, y, withRipple, 150);
            if (
              !isFastMode &&
              durationMs > 0 &&
              stepArg.action !== 'scroll_into_view' &&
              stepArg.action !== 'focus'
            ) {
              cursorLeadMs =
                stepArg.action === 'click'
                  ? Math.max(0, durationMs - 15)
                  : Math.min(70, Math.max(0, Math.round(durationMs * 0.45)));
            }
          }
        }

        const label =
          getElLabel(el) ||
          stepArg.textMatch ||
          stepArg.selector ||
          stepArg.ref ||
          el.tagName.toLowerCase();
        return {
          found: true as const,
          blocked: false as const,
          label,
          // A value read back from a secret field does not leave the page in clear text.
          secret: Boolean(guard?.secretKind(el)),
          hasCoords,
          x,
          y,
          cursorLeadMs,
          closedShadow: stepArg.action === 'choose_option' && Boolean(guard?.hidesContent(el)),
        };
      },
        [step, marker, fastMode, guardToken, approvedTargets, notice]
      );
    };

    let prep = await runPrep();
    if (
      (!prep || !prep.found) &&
      !prep?.selectorError &&
      (i > 0 || Boolean(step.ref)) &&
      (step.ref || step.selector || step.textMatch)
    ) {
      const maxRetries = i > 0 ? 6 : 4;
      for (let retry = 0; retry < maxRetries && !isStopped(); retry += 1) {
        await new Promise((r) => setTimeout(r, 120));
        prep = await runPrep();
        if (prep?.found || prep?.selectorError) break;
      }
    }
    if (halt(i, step.action)) break;

    if (!prep || !prep.found) {
      allOk = false;
      stepResults.push({
        index: i,
        action: given.action,
        ok: false,
        error: prep?.error || 'Target not found.',
      });
      if (stopOnError) break;
      continue;
    }

    if (prep.blocked) {
      try {
        if (!guard) throw new Error('Could not check the target right before acting.');
        if ((await settleBlocked(guard, step.action, [prep.label])) === 'retry') {
          i -= 1;
          continue;
        }
        stepResults.push({ index: i, action: given.action, ok: true, label: prep.label, value: 'realClick' });
      } catch (err) {
        allOk = false;
        stepResults.push({ index: i, action: given.action, ok: false, label: prep.label, error: errorText(err) });
        if (refused || stopOnError) break;
      }
      continue;
    }
    const { secret } = prep;
    let dateCalendar = false;

    const cursorMovedAt = Date.now();
    const readableValue = (value: unknown): unknown =>
      secret && typeof value === 'string' && value ? '***' : value;

    if (prep.hasCoords && typeof prep.x === 'number' && typeof prep.y === 'number') {
      lastCoords = { x: prep.x, y: prep.y };
    }

    if (step.action === 'type' || step.action === 'press_key') {
      const readAndCleanupTagged = async (focusBefore: boolean): Promise<unknown> => {
        const r = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: (actMarker: string, shouldFocus: boolean) => {
              const direct = document.querySelector(`[data-levitate-act="${actMarker}"]`);
              let hit: Element | null = direct;
              if (!hit) {
                const tw = document.createTreeWalker(
                  document.body || document.documentElement,
                  NodeFilter.SHOW_ELEMENT
                );
                let cur: Node | null = tw.currentNode;
                let count = 0;
                while (cur && count < 12000) {
                  count += 1;
                  const sr = (cur as Element).shadowRoot;
                  if (sr && (cur as Element).id !== '__levitate_overlay_host') {
                    const found = sr.querySelector(`[data-levitate-act="${actMarker}"]`);
                    if (found) {
                      hit = found;
                      break;
                    }
                  }
                  cur = tw.nextNode();
                }
              }
              if (!hit) return undefined;
              if (shouldFocus) {
                hit.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                (hit as HTMLElement).focus?.();
                return undefined;
              }
              let val: unknown;
              if ('value' in hit) {
                val = (hit as HTMLInputElement).value;
              } else {
                val = ((hit as HTMLElement).innerText || hit.textContent || '').trim();
              }
              hit.removeAttribute('data-levitate-act');
              return val;
            },
            args: [marker, focusBefore],
          })
          .catch(() => null);
        return r?.[0]?.result;
      };

      try {
        const remainingLead = Math.max(0, (prep.cursorLeadMs ?? 0) - (Date.now() - cursorMovedAt));
        if (remainingLead > 0) {
          await new Promise((r) => setTimeout(r, remainingLead));
        }
        await readAndCleanupTagged(true);
        const cdpT0 = Date.now();
        if (step.action === 'press_key') {
          if (!cdpPressKeyFn || !step.key) {
            throw new Error('CDP press_key handler is unavailable.');
          }
          await cdpPressKeyFn(step.key, step.modifiers ?? []);
          cdpMsTotal += Date.now() - cdpT0;
          await readAndCleanupTagged(false);
          stepResults.push({
            index: i,
            action: 'press_key',
            ok: true,
            label: prep.label,
            value: step.modifiers?.length ? `${step.modifiers.join('+')}+${step.key}` : step.key,
          });
        } else {
          if (!cdpTypeFn) {
            throw new Error('CDP type handler is unavailable.');
          }
          await cdpTypeFn({
            text: step.value ?? '',
            clearFirst: step.clearFirst,
            charByChar: step.charByChar,
            pressEnter: step.pressEnter,
            pressTab: step.pressTab,
            labels: [prep.label],
          });
          cdpMsTotal += Date.now() - cdpT0;
          const actualVal = readableValue(await readAndCleanupTagged(false));
          stepResults.push({
            index: i,
            action: 'type',
            ok: true,
            label: prep.label,
            ...(actualVal !== undefined ? { value: actualVal } : {}),
          });
        }
      } catch (err) {
        await readAndCleanupTagged(false);
        allOk = false;
        stepResults.push({
          index: i,
          action: given.action,
          ok: false,
          label: prep.label,
          error: errorText(err),
        });
        if (refused || stopOnError) break;
      }
      continue;
    }

    if (
      step.action === 'click' &&
      step.realClick &&
      realClickFn &&
      prep.hasCoords &&
      typeof prep.x === 'number' &&
      typeof prep.y === 'number'
    ) {
      await chrome.scripting
        .executeScript({
          target: { tabId },
          func: (actMarker: string) => {
            const direct = document.querySelector(`[data-levitate-act="${actMarker}"]`);
            if (direct) {
              direct.removeAttribute('data-levitate-act');
              return;
            }
            const tw = document.createTreeWalker(
              document.body || document.documentElement,
              NodeFilter.SHOW_ELEMENT
            );
            let cur: Node | null = tw.currentNode;
            let count = 0;
            while (cur && count < 12000) {
              count += 1;
              const sr = (cur as Element).shadowRoot;
              if (sr && (cur as Element).id !== '__levitate_overlay_host') {
                const hit = sr.querySelector(`[data-levitate-act="${actMarker}"]`);
                if (hit) {
                  hit.removeAttribute('data-levitate-act');
                  return;
                }
              }
              cur = tw.nextNode();
            }
          },
          args: [marker],
        })
        .catch(() => {});

      try {
        await armWindowPrintGuard(tabId, 2000).catch(() => {});
        const remainingLead = Math.max(0, (prep.cursorLeadMs ?? 0) - (Date.now() - cursorMovedAt));
        if (remainingLead > 0) {
          await new Promise((r) => setTimeout(r, remainingLead));
        }
        const cdpT0 = Date.now();
        const clicked = await realClickFn(prep.x, prep.y, 'left', 1, { labels: [prep.label] });
        cdpMsTotal += Date.now() - cdpT0;
        if (clicked) await new Promise((r) => setTimeout(r, fastMode ? 25 : 60));
        const blockedPrint = await consumeWindowPrintGuard(tabId);
        if (!clicked) {
          i -= 1;
          continue;
        }
        stepResults.push({
          index: i,
          action: 'click',
          ok: true,
          label: prep.label,
          value: blockedPrint
            ? 'realClick (blocked native window.print() dialog to prevent tab freeze)'
            : 'realClick',
        });
      } catch (err) {
        await consumeWindowPrintGuard(tabId);
        allOk = false;
        stepResults.push({
          index: i,
          action: 'click',
          ok: false,
          label: prep.label,
          error: errorText(err),
        });
        if (refused || stopOnError) break;
      }
      continue;
    }

    if (given.action === 'set_date') {
      try {
        const plan = await dateFieldPlan(tabId, given.value ?? '');
        if ('error' in plan) throw new Error(plan.error);
        if (!('text' in plan)) {
          stepResults.push({ index: i, action: given.action, ok: true, label: prep.label, value: await pickInCalendar(given.value ?? '', prep) });
          await clearActMarker(marker);
          continue;
        }
        // Leaving the field is what makes the page check and format the date.
        step = { ...step, value: plan.text, blur: true };
        dateCalendar = plan.calendar;
      } catch (err) {
        allOk = false;
        await clearActMarker(marker);
        stepResults.push({ index: i, action: given.action, ok: false, label: prep.label, error: errorText(err) });
        if (refused || stopOnError) break;
        continue;
      }
    }

    // 2. Execute declaratively in MAIN world so React/Angular prototypes, trackers & listeners see real state changes
    const remainingMainLead = Math.max(
      0,
      (prep.cursorLeadMs ?? 0) - (Date.now() - cursorMovedAt) - 15
    );
    if (remainingMainLead > 0) {
      await new Promise((r) => setTimeout(r, remainingMainLead));
    }
    type MainOutcome = {
      ok: boolean;
      value?: unknown;
      error?: string;
      /** No option appeared in the DOM: look through the accessibility tree. */
      unseen?: boolean;
      /** If it shows nothing either, open the list here with the real mouse. */
      openCoords?: { x: number; y: number };
      needsCdpMaskFallback?: boolean;
      /** The guard did not allow it: the target asks for approval, changed or needs the real mouse. */
      blocked?: 'target' | 'list' | 'option';
    };
    const mainStartedAt = Date.now();
    const runMainAction = async (
      allowTrustedRetry: boolean,
      skipOpenClick: boolean,
      lookHiddenAt: number | null = null
    ): Promise<MainOutcome | undefined> => {
      if (isStopped()) throw new ActionRefused('STOPPED', STOPPED);
      const execResults = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (
          actMarker: string,
          stepArgs: DomActionStep,
          canTrustedRetry: boolean,
          skipInitialOpen: boolean,
          isFastMode: boolean,
          verifyToken: string,
          spentMs: number,
          askHiddenAt: number | null
        ): MainOutcome | Promise<MainOutcome> => {
          const SKIP_SHADOW_TAGS = new Set([
            'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
          ]);

          const findTaggedDeep = (attr: string, val: string): Element | null => {
            const direct = document.querySelector(`[${attr}="${val}"]`);
            if (direct) return direct;
            const seenSr = new Set<ShadowRoot>();
            let walked = 0;
            const searchNode = (startNode: Node | null, depth: number): Element | null => {
              if (!startNode || depth > 4 || walked >= 12000) return null;
              const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
                acceptNode(node) {
                  const e = node as Element;
                  return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                    ? NodeFilter.FILTER_REJECT
                    : NodeFilter.FILTER_ACCEPT;
                },
              });
              let cur: Node | null = tw.currentNode;
              if (cur && cur.nodeType === Node.ELEMENT_NODE) {
                walked += 1;
                const sr = (cur as Element).shadowRoot;
                if (sr && !seenSr.has(sr)) {
                  seenSr.add(sr);
                  const hit = sr.querySelector(`[${attr}="${val}"]`);
                  if (hit) return hit;
                  const nested = searchNode(sr, depth + 1);
                  if (nested) return nested;
                }
              }
              while ((cur = tw.nextNode()) !== null) {
                walked += 1;
                if (walked >= 12000) break;
                const sr = (cur as Element).shadowRoot;
                if (sr && !seenSr.has(sr)) {
                  seenSr.add(sr);
                  const hit = sr.querySelector(`[${attr}="${val}"]`);
                  if (hit) return hit;
                  const nested = searchNode(sr, depth + 1);
                  if (nested) return nested;
                }
              }
              return null;
            };
            return searchNode(document.body || document.documentElement, 0);
          };

          const el = findTaggedDeep('data-levitate-act', actMarker);
          if (!el) {
            return { ok: false, error: 'Tagged target disappeared before execution.' };
          }
          let preserveActMarker = false;

          // Asks the guard, in the isolated world, whether this element may be activated now. The answer is
          // synchronous and only counts if it cancels the event.
          const allowed = (target: Element, kind: '' | '-look' | '-click' = ''): boolean =>
            !verifyToken ||
            !target.dispatchEvent(
              new CustomEvent(verifyToken + kind, { cancelable: true, composed: true })
            );
          const BLOCKED: MainOutcome = { ok: false, blocked: 'target' };
          /**
           * Outside Turbo, what clicks is the guard, in the isolated world. Returns false if it does not
           * allow it.
           */
          const pressElement = (target: Element): boolean => {
            if (verifyToken) return allowed(target, '-click');
            if (typeof (target as HTMLElement).click === 'function') {
              (target as HTMLElement).click();
            } else {
              const r = target.getBoundingClientRect();
              target.dispatchEvent(
                new MouseEvent('click', {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                  clientX: Math.round(r.left + r.width / 2),
                  clientY: Math.round(r.top + r.height / 2),
                })
              );
            }
            return true;
          };

          // Same mark as egress.ts: page text leaves the executor inside the envelope.
          const fromPage = (s: string): string =>
            `\uFDD0${s.replace(/[\uFDD0\uFDD1]/g, '')}\uFDD1`;

          const norm = (s: string): string =>
            s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

          const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

          const waitMs = (ms: number): Promise<void> =>
            new Promise((resolve) => setTimeout(resolve, ms));

          const queryAllDeep = (
            root: Document | Element | ShadowRoot,
            sel: string,
            maxNodes = 800,
            forceShadow = false
          ): Element[] => {
            const out: Element[] = [];
            const seen = new Set<Element>();
            const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
              for (const m of nodeRoot.querySelectorAll(sel)) {
                if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
                  continue;
                }
                if (!seen.has(m)) {
                  seen.add(m);
                  out.push(m);
                  if (out.length >= maxNodes) return true;
                }
              }
              return false;
            };
            if (addMatches(root)) return out;
            if (out.length > 0 && !forceShadow) return out;
            const shadowRoots: ShadowRoot[] = [];
            const seenSr = new Set<ShadowRoot>();
            let walked = 0;
            const walkShadows = (startNode: Node | null, depth: number) => {
              if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
              const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
                acceptNode(node) {
                  const e = node as Element;
                  return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                    ? NodeFilter.FILTER_REJECT
                    : NodeFilter.FILTER_ACCEPT;
                },
              });
              let cur: Node | null = tw.currentNode;
              if (cur && cur.nodeType === Node.ELEMENT_NODE) {
                walked += 1;
                const sr = (cur as Element).shadowRoot;
                if (sr && !seenSr.has(sr)) {
                  seenSr.add(sr);
                  shadowRoots.push(sr);
                  walkShadows(sr, depth + 1);
                }
              }
              while ((cur = tw.nextNode()) !== null) {
                walked += 1;
                if (walked >= 12000 || shadowRoots.length >= 60) break;
                const sr = (cur as Element).shadowRoot;
                if (sr && !seenSr.has(sr)) {
                  seenSr.add(sr);
                  shadowRoots.push(sr);
                  walkShadows(sr, depth + 1);
                }
              }
            };
            walkShadows(root === document ? document.body || document.documentElement : root, 0);
            for (const sr of shadowRoots) {
              if (addMatches(sr)) return out;
            }
            return out;
          };

          const isVisible = (target: Element): boolean => {
            if (
              target.id === '__levitate_overlay_host' ||
              target.closest('#__levitate_overlay_host')
            ) {
              return false;
            }
            const rect = target.getBoundingClientRect();
            if (rect.width <= 1 || rect.height <= 1) return false;
            const style = window.getComputedStyle(target);
            return style.visibility !== 'hidden' && style.display !== 'none';
          };

          const resetTracker = (target: Element, prevVal: string) => {
            const tracker = (
              target as unknown as { _valueTracker?: { setValue?: (v: string) => void } }
            )._valueTracker;
            if (tracker && typeof tracker.setValue === 'function') {
              tracker.setValue(prevVal);
            }
          };

          const focusTarget = (target: Element) => {
            if (typeof (target as HTMLElement).focus === 'function') {
              (target as HTMLElement).focus();
            }
            target.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
          };

          const blurTarget = (target: Element) => {
            if (typeof (target as HTMLElement).blur === 'function') {
              (target as HTMLElement).blur();
            }
            target.dispatchEvent(new FocusEvent('blur', { bubbles: false, composed: true }));
            target.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }));
          };

          const dispatchTextEvents = (
            target: Element,
            data: string,
            inputType: string,
            emitChange = true
          ) => {
            try {
              target.dispatchEvent(
                new InputEvent('beforeinput', {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                  data,
                  inputType,
                })
              );
            } catch {
              // Ignore browsers rejecting synthetic beforeinput options
            }
            try {
              target.dispatchEvent(
                new InputEvent('input', {
                  bubbles: true,
                  composed: true,
                  data,
                  inputType,
                })
              );
            } catch {
              target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            }
            if (emitChange) {
              target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            }
          };

          /** Returns false if the guard blocks the click, before or after the mouse goes "down". */
          const clickTargetElement = (target: Element): boolean => {
            if (!allowed(target, '-look')) return false;
            const r = target.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            try {
              target.dispatchEvent(
                new PointerEvent('pointerdown', {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                  clientX: cx,
                  clientY: cy,
                })
              );
            } catch {
              // Ignore PointerEvent fallback
            }
            target.dispatchEvent(
              new MouseEvent('mousedown', {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: cx,
                clientY: cy,
              })
            );
            try {
              target.dispatchEvent(
                new PointerEvent('pointerup', {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                  clientX: cx,
                  clientY: cy,
                })
              );
            } catch {
              // Ignore PointerEvent fallback
            }
            target.dispatchEvent(
              new MouseEvent('mouseup', {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: cx,
                clientY: cy,
              })
            );
            // The events above run page code, which may have changed the label: the guard checks again
            // before clicking.
            return pressElement(target);
          };

          const setNativeControlText = (
            target: Element,
            val: string,
            inputType: string,
            emitChange = true
          ): boolean => {
            const tag = target.tagName.toLowerCase();
            let prevVal = '';
            if (tag === 'input') {
              prevVal = (target as HTMLInputElement).value;
              const setter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype,
                'value'
              )?.set;
              if (setter) setter.call(target, val);
              else (target as HTMLInputElement).value = val;
            } else if (tag === 'textarea') {
              prevVal = (target as HTMLTextAreaElement).value;
              const setter = Object.getOwnPropertyDescriptor(
                window.HTMLTextAreaElement.prototype,
                'value'
              )?.set;
              if (setter) setter.call(target, val);
              else (target as HTMLTextAreaElement).value = val;
            } else if ((target as HTMLElement).isContentEditable) {
              prevVal = target.textContent || '';
              target.textContent = val;
            } else if ('value' in target) {
              prevVal = String((target as HTMLInputElement).value ?? '');
              (target as HTMLInputElement).value = val;
            } else {
              return false;
            }
            resetTracker(target, prevVal === val ? (val === '' ? ' ' : '') : prevVal);
            dispatchTextEvents(target, val, inputType, emitChange);
            return true;
          };

          const readControlValue = (target: Element): unknown => {
            const tag = target.tagName.toLowerCase();
            const inputEl = target as HTMLInputElement;
            if (tag === 'input') {
              const t = (inputEl.type || '').toLowerCase();
              if (t === 'checkbox' || t === 'radio') return inputEl.checked;
              if (t === 'file') {
                return Array.from(inputEl.files || []).map((f) => f.name);
              }
            }
            if ('value' in target) {
              return (target as HTMLInputElement).value;
            }
            return cleanText((target as HTMLElement).innerText || target.textContent || '');
          };

          const handleNativeSelect = (selectEl: HTMLSelectElement): MainOutcome => {
            const rawVal = stepArgs.value ?? '';
            const opts = Array.from(selectEl.options);
            const needle = norm(rawVal);
            const matchOpt =
              opts.find((o) => o.value === rawVal) ||
              opts.find((o) => norm(cleanText(o.text)) === needle) ||
              opts.find(
                (o) =>
                  norm(cleanText(o.text)).includes(needle) || norm(o.value).includes(needle)
              );
            if (!matchOpt) {
              const preview = opts
                .slice(0, 6)
                .map((o) => cleanText(o.text) || o.value)
                .join(', ');
              return {
                ok: false,
                error: `Option "${rawVal}" not found in <select> (available: ${fromPage(preview)}).`,
              };
            }

            // Choosing the option is the same as clicking it.
            if (!allowed(matchOpt, '-look')) return BLOCKED;
            focusTarget(selectEl);
            const prevVal = selectEl.value;
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLSelectElement.prototype,
              'value'
            )?.set;
            if (setter) setter.call(selectEl, matchOpt.value);
            else selectEl.value = matchOpt.value;
            matchOpt.selected = true;
            resetTracker(selectEl, prevVal === matchOpt.value ? '' : prevVal);
            selectEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            selectEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            if (stepArgs.blur && !(stepArgs.action === 'fill' && stepArgs.pressEnter)) {
              blurTarget(selectEl);
            }
            return {
              ok: true,
              value: cleanText(matchOpt.text) || matchOpt.value,
            };
          };

          try {
            if (stepArgs.action === 'scroll_into_view') {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              return { ok: true };
            }

            if (stepArgs.action === 'focus') {
              focusTarget(el);
              return { ok: true };
            }

            if (stepArgs.action === 'blur') {
              blurTarget(el);
              return { ok: true, value: readControlValue(el) };
            }

            if (stepArgs.action === 'click') {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              const wPrint = window as unknown as { print: () => void };
              const origPrint =
                typeof wPrint.print === 'function' ? wPrint.print.bind(wPrint) : undefined;
              let blockedPrint = false;
              if (origPrint) {
                wPrint.print = () => {
                  blockedPrint = true;
                };
              }
              let clicked = false;
              try {
                clicked = clickTargetElement(el);
              } finally {
                if (origPrint) {
                  wPrint.print = origPrint;
                }
              }
              if (!clicked) return BLOCKED;
              const tag = el.tagName.toLowerCase();
              const role = el.getAttribute('role');
              const typeAttr = (el.getAttribute('type') || '').toLowerCase();
              const stateCtrl =
                (el.matches('input[type="radio"], input[type="checkbox"]')
                  ? (el as HTMLInputElement)
                  : (el.querySelector('input[type="radio"], input[type="checkbox"]') as HTMLInputElement | null));
              const stateParts: string[] = [];
              if (stateCtrl && typeof stateCtrl.checked === 'boolean') {
                stateParts.push(`checked=${stateCtrl.checked}`);
              }
              const ariaChecked = el.getAttribute('aria-checked');
              if (ariaChecked === 'true' || ariaChecked === 'false') {
                stateParts.push(`aria-checked=${ariaChecked}`);
              }
              const ariaSelected = el.getAttribute('aria-selected');
              if (ariaSelected === 'true' || ariaSelected === 'false') {
                stateParts.push(`selected=${ariaSelected}`);
              } else if (
                el.classList.contains('ant-segmented-item-selected') ||
                el.classList.contains('ant-radio-button-wrapper-checked') ||
                el.classList.contains('ant-tabs-tab-active')
              ) {
                stateParts.push('selected=true');
              }
              const desc = `clicked <${tag}${typeAttr ? `[${typeAttr}]` : ''}${role ? ` role=${role}` : ''}>${stateParts.length > 0 ? ` ${stateParts.join(' ')}` : ''}`;
              return blockedPrint
                ? { ok: true, value: `${desc} (blocked native window.print() dialog to prevent tab freeze)` }
                : { ok: true, value: desc };
            }

            // Click and menu option are checked at the click itself, just above and further on.
            if (
              /^(?:fill|clear|select|choose_option|check)$/.test(stepArgs.action) &&
              !allowed(el)
            ) {
              return BLOCKED;
            }

            if (stepArgs.action === 'fill' || stepArgs.action === 'clear') {
              const val = stepArgs.action === 'clear' ? '' : (stepArgs.value ?? '');
              const elTag = el.tagName.toLowerCase();
              if (stepArgs.action === 'fill' && elTag === 'select') {
                return handleNativeSelect(el as HTMLSelectElement);
              }
              if (stepArgs.action === 'fill' && elTag === 'input') {
                const inpType = ((el as HTMLInputElement).type || '').toLowerCase();
                if (inpType === 'checkbox' || inpType === 'radio') {
                  const desired = !/^(?:false|0|no|off)$/i.test(val.trim());
                  const inp = el as HTMLInputElement;
                  if (inp.checked !== desired && !pressElement(inp)) return BLOCKED;
                  if (stepArgs.pressEnter) focusTarget(inp);
                  if (inp.checked !== desired) {
                    const prevStr = String(inp.checked);
                    const setter = Object.getOwnPropertyDescriptor(
                      window.HTMLInputElement.prototype,
                      'checked'
                    )?.set;
                    if (setter) setter.call(inp, desired);
                    else inp.checked = desired;
                    resetTracker(inp, prevStr);
                    inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                    inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                  }
                  return { ok: true, value: inp.checked };
                }
              }

              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              focusTarget(el);

              const setOk = setNativeControlText(
                el,
                val,
                stepArgs.action === 'clear' ? 'deleteContentBackward' : 'insertText',
                true
              );
              if (!setOk) {
                return {
                  ok: false,
                  error: `Element <${fromPage(elTag)}> does not accept text input.`,
                };
              }

              if (
                stepArgs.action === 'fill' &&
                stepArgs.autoMaskFallback !== false &&
                elTag === 'input' &&
                val.trim().length > 0
              ) {
                const inp = el as HTMLInputElement;
                const actualStr = String(inp.value || '');
                const valDigits = val.replace(/\D/g, '');
                const actualDigits = actualStr.replace(/\D/g, '');
                const maxLen = inp.maxLength;
                const lostMaskedDigits =
                  valDigits.length >= 4 &&
                  (maxLen <= 0 || maxLen >= valDigits.length) &&
                  actualDigits.length < Math.min(valDigits.length, Math.ceil(valDigits.length * 0.5));
                if (actualStr.trim().length === 0 || lostMaskedDigits) {
                  preserveActMarker = true;
                  focusTarget(el);
                  return {
                    ok: false,
                    needsCdpMaskFallback: true,
                  };
                }
              }

              // Enter is a real key, pressed after this, and the field only loses focus after it.
              if (stepArgs.blur && !stepArgs.pressEnter) {
                blurTarget(el);
              }
              return { ok: true, value: readControlValue(el) };
            }

            if (stepArgs.action === 'select') {
              if (el.tagName.toLowerCase() !== 'select') {
                return {
                  ok: false,
                  error: `Expected <select> element, got <${fromPage(el.tagName.toLowerCase())}>. Use "choose_option" for custom comboboxes/dropdowns.`,
                };
              }
              return handleNativeSelect(el as HTMLSelectElement);
            }

            if (stepArgs.action === 'choose_option') {
              if (el.tagName.toLowerCase() === 'select') {
                return handleNativeSelect(el as HTMLSelectElement);
              }

              preserveActMarker = true;
              // This wait runs in the page for up to 15 s: the stop has to reach here.
              let stoppedHere = false;
              const onStop = () => {
                stoppedHere = true;
              };
              window.addEventListener('levitate:stop', onStop, true);
              const STOPPED_HERE: MainOutcome = { ok: false, error: 'Stopped.' };
              const barred = (at: MainOutcome['blocked']): MainOutcome => {
                preserveActMarker = false;
                return { ok: false, blocked: at };
              };
              return (async (): Promise<MainOutcome> => {
                try {
                  const targetVal = (stepArgs.value ?? '').trim();
                  const needle = norm(targetVal);
                  const normLoose = (s: string): string =>
                    norm(s).replace(/[-_/.,*()+]+/g, ' ').replace(/\s+/g, ' ').trim();
                  const looseNeedle = normLoose(targetVal);
                  const filterTxt = stepArgs.filterText?.trim();
                  const timeoutMs = Math.min(15000, Math.max(100, stepArgs.timeoutMs ?? 3000));
                  const optionSelector = [
                    '[role="option"]',
                    '[role="menuitem"]',
                    '[role="menuitemradio"]',
                    'mat-option',
                    '.mat-option',
                    '.mat-mdc-option',
                    '.ng-dropdown-panel .ng-option',
                    '.ng-option',
                    '.vs__dropdown-option',
                    '.choices__item--selectable',
                    '.combo-option',
                    '.combo-menu [role="option"]',
                    '[class*="combo-option"]',
                    '[class*="combo__option"]',
                    '[id^="react-select-"][id*="-option-"]',
                    '[class*="react-select__option"]',
                    '[class*="-MenuList"] > div',
                    '.select2-results__option',
                    '.ant-select-item-option',
                    '.p-dropdown-item',
                    '.v-list-item',
                    '[data-radix-collection-item]',
                    '[role="listbox"] li',
                    '[role="menu"] li',
                    '.dropdown-menu .dropdown-item',
                    '.ant-picker-cell-in-view:not(.ant-picker-cell-disabled) .ant-picker-cell-inner',
                    '.ant-picker-cell-in-view:not(.ant-picker-cell-disabled)',
                    '.MuiPickersDay-root:not(.Mui-disabled)',
                    '.mat-calendar-body-cell:not(.mat-calendar-body-disabled)',
                  ].join(', ');

                  const collectControlIds = (node: Element): string[] => {
                    const ids: string[] = [];
                    const addAttr = (attrVal: string | null) => {
                      if (!attrVal) return;
                      for (const token of attrVal.split(/\s+/)) {
                        if (token.trim()) ids.push(token.trim());
                      }
                    };
                    addAttr(node.getAttribute('aria-controls'));
                    addAttr(node.getAttribute('aria-owns'));
                    for (const sub of node.querySelectorAll('[aria-controls], [aria-owns]')) {
                      addAttr(sub.getAttribute('aria-controls'));
                      addAttr(sub.getAttribute('aria-owns'));
                    }
                    return ids;
                  };
                  const ngSelectHost =
                    el.tagName.toLowerCase() === 'ng-select' ? el : el.closest('ng-select');
                  const antSelectHost = el.closest('.ant-select');
                  const ownListboxIds = collectControlIds(ngSelectHost || el);
                  const isReactSelectTarget =
                    el.id.startsWith('react-select-') ||
                    Boolean(el.closest('[class*="react-select"], [class*="-container"]'));

                  /** Returns false if the guard blocks the click that opens the list. */
                  const openDropdownControl = (): boolean => {
                    focusTarget(el);
                    const innerTriggerText = el.matches('.combo__trigger')
                      ? el.querySelector('.combo__texto')
                      : null;
                    const ngContainer = ngSelectHost?.querySelector('.ng-select-container');
                    const antSelector = antSelectHost?.querySelector('.ant-select-selector');
                    const reactControl =
                      el.tagName.toLowerCase() === 'input'
                        ? el.closest('[class*="control"], [class*="-control"]')
                        : null;
                    const primaryOpenTarget =
                      innerTriggerText && isVisible(innerTriggerText)
                        ? innerTriggerText
                        : ngContainer && isVisible(ngContainer)
                          ? ngContainer
                          : antSelector && isVisible(antSelector)
                            ? antSelector
                            : reactControl && isVisible(reactControl)
                              ? reactControl
                              : el;
                    if (!clickTargetElement(primaryOpenTarget)) return false;
                    if ((isReactSelectTarget || Boolean(ngSelectHost)) && !filterTxt) {
                      el.dispatchEvent(
                        new KeyboardEvent('keydown', {
                          key: 'ArrowDown',
                          code: 'ArrowDown',
                          keyCode: 40,
                          which: 40,
                          bubbles: true,
                          cancelable: true,
                        })
                      );
                    }
                    return true;
                  };

                  if (!skipInitialOpen) {
                    const staleOverlays = queryAllDeep(
                      document,
                      '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, [role="listbox"], .mat-select-panel, .mat-mdc-select-panel, .ng-dropdown-panel, .combo-menu, [class*="react-select__menu"]',
                      30
                    ).filter((ov) => {
                      if (!isVisible(ov)) return false;
                      if (ov.contains(el) || el.contains(ov)) return false;
                      if (ov.id && ownListboxIds.includes(ov.id)) return false;
                      return true;
                    });
                    if (staleOverlays.length > 0) {
                      const backdrop = document.querySelector(
                        '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing'
                      );
                      if (backdrop && isVisible(backdrop) && !clickTargetElement(backdrop)) {
                        return barred('target');
                      }
                      const active = document.activeElement || document.body;
                      if (active) {
                        active.dispatchEvent(
                          new KeyboardEvent('keydown', {
                            key: 'Escape',
                            code: 'Escape',
                            keyCode: 27,
                            which: 27,
                            bubbles: true,
                            cancelable: true,
                          })
                        );
                      }
                      await waitMs(120);
                      if (stoppedHere) return STOPPED_HERE;
                    }

                    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                    if (!openDropdownControl()) return barred('list');
                  }

                  let appliedFilterOnTarget = false;
                  let appliedFilterOnOverlay = false;
                  let openRetryCount = skipInitialOpen ? 1 : 0;

                  if (filterTxt) {
                    const inlineInput =
                      el.tagName.toLowerCase() === 'input' || el.tagName.toLowerCase() === 'textarea'
                        ? el
                        : (ngSelectHost || el).querySelector('input:not([type="hidden"]), textarea');
                    if (inlineInput && isVisible(inlineInput)) {
                      focusTarget(inlineInput);
                      setNativeControlText(inlineInput, filterTxt, 'insertText', false);
                      appliedFilterOnTarget = true;
                    }
                  }

                  const started = Date.now();
                  // Back from the service to here in the same step: there is a single deadline.
                  const deadline = started + Math.max(200, timeoutMs - spentMs);
                  let lastVisibleTexts: string[] = [];
                  let lastMatchCount = 0;
                  // Building the tree of 12 thousand elements takes almost a second: on such a page, the
                  // ordinary list that is just slow gets more time to arrive.
                  const lookAt =
                    askHiddenAt !== null && document.getElementsByTagName('*').length > 5000
                      ? askHiddenAt * 2.5
                      : askHiddenAt;

                  while (Date.now() <= deadline && !stoppedHere) {
                    if (filterTxt && !appliedFilterOnOverlay) {
                      const overlayInputs = queryAllDeep(
                        document,
                        '[role="listbox"] input, [role="dialog"] input, .cdk-overlay-container input, .ng-select .ng-input input, .ng-dropdown-panel input, .MuiPopover-root input, .select2-dropdown input, .select2-search__field, .p-dropdown-panel input, .ant-select-dropdown input',
                        20
                      ).filter((inp) => isVisible(inp) && inp !== el && !el.contains(inp));
                      if (overlayInputs.length > 0 && overlayInputs[0]) {
                        focusTarget(overlayInputs[0]);
                        setNativeControlText(overlayInputs[0], filterTxt, 'insertText', false);
                        appliedFilterOnOverlay = true;
                        appliedFilterOnTarget = true;
                      }
                    }

                    const listed = queryAllDeep(document, optionSelector, 600);
                    const candidates = listed.filter((opt) => {
                      if (!isVisible(opt)) return false;
                      if (opt.getAttribute('aria-disabled') === 'true') return false;
                      if (
                        opt.getAttribute('aria-disabled') === 'true' ||
                        opt.classList.contains('mat-option-disabled') ||
                        opt.classList.contains('mat-mdc-option-disabled') ||
                        opt.classList.contains('ng-option-disabled') ||
                        opt.classList.contains('ant-select-item-option-disabled') ||
                        opt.classList.contains('p-disabled') ||
                        opt.classList.contains('disabled')
                      ) {
                        return false;
                      }
                      if (opt.closest('nav, aside, [role="navigation"], .ant-layout-sider, .ant-menu-inline')) {
                        return false;
                      }
                      if (opt.closest('.ant-menu-vertical') && !opt.closest('.ant-menu-submenu-popup')) {
                        return false;
                      }
                      if (opt.matches('[role="menuitem"], [role="menu"] li')) {
                        if (
                          opt.closest(
                            '.ant-dropdown, .ant-menu-submenu-popup, .MuiPopover-paper, .MuiMenu-paper, .cdk-overlay-pane, [data-radix-popper-content-wrapper], .dropdown-menu.show'
                          )
                        ) {
                          return true;
                        }
                        let cur: Element | null = opt.closest('[role="menu"]') || opt.parentElement;
                        for (let depth = 0; depth < 4 && cur; depth += 1) {
                          const pos = window.getComputedStyle(cur).position;
                          if (pos === 'fixed' || pos === 'absolute') return true;
                          cur = cur.parentElement;
                        }
                        return false;
                      }
                      return true;
                    });

                    const texts: string[] = [];
                    const matchedOpts: Array<{ opt: Element; text: string; score: number }> = [];

                    for (const opt of candidates) {
                      const rawText = cleanText(
                        (opt as HTMLElement).innerText ||
                          opt.textContent ||
                          opt.getAttribute('aria-label') ||
                          opt.getAttribute('title') ||
                          ''
                      );
                      if (!rawText) continue;
                      texts.push(rawText);
                      const optNorm = norm(rawText);

                      let score = 0;
                      if (optNorm === needle) score = 30;
                      else if (optNorm.startsWith(needle)) score = 20;
                      else if (optNorm.includes(needle)) score = 10;
                      else if (looseNeedle) {
                        const optLoose = normLoose(rawText);
                        if (optLoose === looseNeedle) score = 24;
                        else if (optLoose.startsWith(looseNeedle)) score = 16;
                        else if (optLoose.includes(looseNeedle)) score = 8;
                      }
                      if (score === 0) continue;

                      if (
                        opt.closest(
                          '[role="listbox"], [role="menu"], .cdk-overlay-container, .ng-dropdown-panel, .MuiPopover-root, .select2-dropdown, .ant-select-dropdown, .p-dropdown-panel, .combo-menu, [class*="react-select__menu"]'
                        )
                      ) {
                        score += 15;
                      }
                      if (ownListboxIds.length > 0) {
                        const ownsMatch = ownListboxIds.some((lbId) => {
                          const lb = document.getElementById(lbId);
                          return lb ? lb.contains(opt) : false;
                        });
                        if (ownsMatch) score += 25;
                      }

                      matchedOpts.push({ opt, text: rawText, score });
                    }

                    lastVisibleTexts = texts;
                    lastMatchCount = matchedOpts.length;

                    let chosen: { opt: Element; text: string; score: number } | undefined;
                    if (matchedOpts.length > 0) {
                      matchedOpts.sort((a, b) => b.score - a.score);
                      if (typeof stepArgs.optionIndex === 'number') {
                        chosen = matchedOpts[stepArgs.optionIndex];
                      } else {
                        chosen = matchedOpts[0];
                      }
                    }

                    if (chosen) {
                      chosen.opt.scrollIntoView({
                        block: 'nearest',
                        inline: 'nearest',
                        behavior: 'instant',
                      });
                      const optRect = chosen.opt.getBoundingClientRect();
                      if (optRect.width > 0 && optRect.height > 0) {
                        const host = Object.hasOwn(window, '__levitateOverlay') ? (window as unknown as OverlayWindow).__levitateOverlay : undefined;
                        if (host) {
                          const optDurationMs = host.__levPoint(
                            optRect.left + optRect.width / 2,
                            optRect.top + optRect.height / 2,
                            true,
                            isFastMode ? 0 : 110
                          );
                          const optLead = Math.max(0, optDurationMs - 15);
                          if (optLead > 0) {
                            await waitMs(optLead);
                          }
                        }
                      }
                      if (stoppedHere) return STOPPED_HERE;
                      if (!clickTargetElement(chosen.opt)) return barred('option');
                      await waitMs(isFastMode ? 35 : 70);
                      if (stepArgs.blur) {
                        blurTarget(el);
                      }
                      preserveActMarker = false;
                      return { ok: true, value: chosen.text };
                    }

                    const elapsed = Date.now() - started;
                    if (lookAt !== null && elapsed + spentMs >= lookAt) {
                      // An option that is in the DOM and was refused above, such as one disabled only by
                      // class, must not come back through the tree.
                      const refusedHere = listed.some(
                        (opt) =>
                          !candidates.includes(opt) &&
                          isVisible(opt) &&
                          normLoose(opt.textContent || opt.getAttribute('aria-label') || '').includes(looseNeedle)
                      );
                      if (!refusedHere) {
                        preserveActMarker = true;
                        return { ok: false, unseen: true };
                      }
                    }
                    // The control says the list is open: clicking again would close it.
                    const saysOpen = [el, el.closest('[role="combobox"]'), el.querySelector('[role="combobox"]')].some(
                      (c) => c?.getAttribute('aria-expanded') === 'true'
                    );
                    if (candidates.length === 0 && canTrustedRetry && !saysOpen && elapsed >= 220) {
                      const openHost =
                        ngSelectHost?.querySelector('.ng-select-container') ||
                        antSelectHost?.querySelector('.ant-select-selector') ||
                        (el.tagName.toLowerCase() === 'input'
                          ? el.closest('[class*="control"], [class*="-control"]')
                          : null) ||
                        el;
                      const rect = openHost.getBoundingClientRect();
                      if (rect.width > 0 && rect.height > 0) {
                        preserveActMarker = true;
                        return {
                          ok: false,
                          unseen: true,
                          openCoords: {
                            x: Math.round(rect.left + rect.width / 2),
                            y: Math.round(rect.top + rect.height / 2),
                          },
                        };
                      }
                    }
                    if (
                      candidates.length === 0 &&
                      // With the real mouse at hand, it is what opens again, on the control itself: the
                      // button searched for around here may belong to another field.
                      !canTrustedRetry &&
                      !skipInitialOpen &&
                      ((elapsed >= 180 && openRetryCount === 0) ||
                        (elapsed >= 700 && openRetryCount === 1))
                    ) {
                      openRetryCount += 1;
                      const altTrigger =
                        ngSelectHost?.querySelector('.ng-arrow-wrapper, .ng-select-container') ||
                        antSelectHost?.querySelector('.ant-select-selector') ||
                        (el.tagName.toLowerCase() === 'input'
                          ? el.closest('[class*="control"], [class*="-control"]')
                          : null) ||
                        el.closest('[role="combobox"]') ||
                        el.parentElement?.querySelector(
                          'button, [role="button"], .mat-select-arrow-wrapper'
                        ) ||
                        el;
                      if (!clickTargetElement(altTrigger)) return barred('list');
                      if (isReactSelectTarget || el.tagName.toLowerCase() === 'input') {
                        el.dispatchEvent(
                          new KeyboardEvent('keydown', {
                            key: 'ArrowDown',
                            code: 'ArrowDown',
                            keyCode: 40,
                            which: 40,
                            bubbles: true,
                            cancelable: true,
                          })
                        );
                      }
                      if (
                        filterTxt &&
                        !appliedFilterOnTarget &&
                        (el.tagName.toLowerCase() === 'input' ||
                          el.tagName.toLowerCase() === 'textarea')
                      ) {
                        setNativeControlText(el, filterTxt, 'insertText', false);
                        appliedFilterOnTarget = true;
                      }
                    }

                    if (Date.now() >= deadline) break;
                    await waitMs(80);
                  }

                  preserveActMarker = false;
                  const preview = lastVisibleTexts.slice(0, 10).join(', ');
                  if (typeof stepArgs.optionIndex === 'number' && lastMatchCount > 0) {
                    return {
                      ok: false,
                      error: `Option "${targetVal}" at optionIndex=${stepArgs.optionIndex} not found (${lastMatchCount} matching option(s); visible: ${fromPage(preview)}).`,
                    };
                  }
                  return {
                    ok: false,
                    error: preview
                      ? `Option "${targetVal}" not found (visible options: ${fromPage(preview)}).`
                      : `Option "${targetVal}" not found (no visible options appeared after ${timeoutMs}ms).`,
                  };
                } catch (err) {
                  preserveActMarker = false;
                  return {
                    ok: false,
                    error: `Page script error: ${fromPage(err instanceof Error ? err.message : String(err))}`,
                  };
                } finally {
                  window.removeEventListener('levitate:stop', onStop, true);
                  if (!preserveActMarker || stoppedHere) {
                    el.removeAttribute('data-levitate-act');
                  }
                }
              })();
            }

            if (stepArgs.action === 'check') {
              const desired = stepArgs.checked !== false;
              const inputEl = el as HTMLInputElement;
              if (
                el.tagName.toLowerCase() === 'input' &&
                (inputEl.type === 'checkbox' || inputEl.type === 'radio')
              ) {
                if (inputEl.checked !== desired && !pressElement(inputEl)) return BLOCKED;
                if (inputEl.checked !== desired) {
                  const prevStr = String(inputEl.checked);
                  const setter = Object.getOwnPropertyDescriptor(
                    window.HTMLInputElement.prototype,
                    'checked'
                  )?.set;
                  if (setter) setter.call(inputEl, desired);
                  else inputEl.checked = desired;
                  resetTracker(inputEl, prevStr);
                  inputEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                  inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                }
                return { ok: true, value: inputEl.checked };
              }
              const roleChecked = el.getAttribute('aria-checked');
              if (roleChecked !== String(desired) && !pressElement(el)) return BLOCKED;
              return { ok: true, value: el.getAttribute('aria-checked') === 'true' || desired };
            }

            if (stepArgs.action === 'get_value') {
              return { ok: true, value: readControlValue(el) };
            }

            return { ok: false, error: `Unsupported action: ${String(stepArgs.action)}` };
          } catch (err) {
            return {
              ok: false,
              error: `Page script error: ${fromPage(err instanceof Error ? err.message : String(err))}`,
            };
          } finally {
            if (!preserveActMarker) {
              el.removeAttribute('data-levitate-act');
            }
          }
        },
        args: [marker, step, allowTrustedRetry, skipOpenClick, fastMode, guardToken, Date.now() - mainStartedAt, lookHiddenAt],
      });

      const outcome = execResults[0]?.result as MainOutcome | undefined;
      // The sentence is ours, but it was built in the page world, which can replace the JavaScript
      // functions used to build it: everything there counts as its text.
      return outcome?.error ? { ...outcome, error: fromPage(outcome.error) } : outcome;
    };

    let mainOutcome: MainOutcome | undefined;
    const preNavTab =
      step.action === 'click' ? await chrome.tabs.get(tabId).catch(() => null) : null;
    try {
      const findHidden = step.action === 'choose_option' && realClickFn ? options?.findHiddenOptionFn : undefined;
      // The simulated click does not reach a button inside closed shadow DOM: open with the mouse.
      const byMouse = Boolean(findHidden && prep.closedShadow && prep.hasCoords && listOpenAt !== i);
      if (byMouse && realClickFn) {
        const cdpT0 = Date.now();
        const opened = await realClickFn(prep.x, prep.y, 'left', 1, { labels: [prep.label] });
        cdpMsTotal += Date.now() - cdpT0;
        if (!opened) {
          i -= 1; // approval had to be requested: check the target and click again
          continue;
        }
        await new Promise((r) => setTimeout(r, fastMode ? 80 : 120));
      }
      mainOutcome = await runMainAction(
        Boolean(realClickFn && step.action === 'choose_option' && !byMouse),
        byMouse || listOpenAt === i,
        // List already open, or known to be hidden: look right away.
        !findHidden ? null : byMouse || listOpenAt === i ? 0 : HIDDEN_LIST_MS
      );
      if (mainOutcome?.ok && step.action === 'click') {
        await new Promise((r) => setTimeout(r, fastMode ? 20 : 45));
      }
      if (mainOutcome?.needsCdpMaskFallback && cdpTypeFn) {
        autoMaskFallbacks += 1;
        const cdpT0 = Date.now();
        await cdpTypeFn({
          text: step.value ?? '',
          clearFirst: true,
          charByChar: true,
          pressEnter: step.pressEnter,
          pressTab: step.pressTab,
          labels: [prep.label],
        });
        cdpMsTotal += Date.now() - cdpT0;
        const fallbackRead = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: (actMarker: string) => {
              const hit = document.querySelector(`[data-levitate-act="${actMarker}"]`) as HTMLInputElement | null;
              if (!hit) return undefined;
              const v = hit.value;
              hit.removeAttribute('data-levitate-act');
              return v;
            },
            args: [marker],
          })
          .catch(() => null);
        mainOutcome = { ok: true, value: fallbackRead?.[0]?.result };
      } else if (mainOutcome?.ok && step.action === 'fill' && (step.pressEnter || step.pressTab) && cdpPressKeyFn) {
        const cdpT0 = Date.now();
        // Only the real key submits a form: the page ignores the simulated one, and the step answered that
        // it worked without having sent anything. The guard judges it at the instant of pressing.
        for (const key of [...(step.pressEnter ? ['Enter'] : []), ...(step.pressTab ? ['Tab'] : [])]) {
          await cdpPressKeyFn(key, []).catch((err: unknown) => {
            throw err instanceof ActionRefused ? new ActionRefused(err.code, `${err.message} The field had already been filled.`) : err;
          });
        }
        cdpMsTotal += Date.now() - cdpT0;
        if (step.pressEnter && step.blur && !step.pressTab) await blurFocused();
      }

      let askedAgain = false;
      let mayReopen = !byMouse;
      while (mainOutcome?.unseen && realClickFn) {
        const cdpT0 = Date.now();
        // Building the tree of a large page is expensive: before that, try opening with the mouse.
        const hidden = mainOutcome.openCoords
          ? null
          : await findHidden?.(step.value ?? '', step.optionIndex).catch(() => null);
        if (isStopped()) throw new ActionRefused('STOPPED', STOPPED);
        if (hidden && 'problem' in hidden) throw new Error(`Option "${step.value}": ${hidden.problem}`);
        const point = hidden ?? mainOutcome.openCoords;
        const clicked = point
          ? await realClickFn(point.x, point.y, 'left', 1, hidden ? { labels: [hidden.name] } : {})
          : true;
        cdpMsTotal += Date.now() - cdpT0;
        if (!clicked) {
          // Approval had to be requested. The list found is still open: do not click the control.
          if (hidden) listOpenAt = i;
          askedAgain = true;
          break;
        }
        if (hidden) {
          await new Promise((r) => setTimeout(r, fastMode ? 35 : 70));
          if (step.blur) await blurFocused();
          await clearActMarker(marker);
          mainOutcome = { ok: true, value: hidden.name };
          break;
        }
        if (point) {
          mayReopen = false;
          await new Promise((r) => setTimeout(r, fastMode ? 80 : 120));
        }
        // Slow list: looks again at increasingly wider intervals.
        const spent = Date.now() - mainStartedAt;
        mainOutcome = await runMainAction(mayReopen, true, findHidden ? Math.max(HIDDEN_LIST_MS, spent * 2.5) : null);
      }
      if (askedAgain) {
        i -= 1;
        continue;
      }
    } catch (err) {
      // Fallback cleanup of marker if MAIN execution threw
      await clearActMarker(marker);
      mainOutcome = {
        ok: false,
        error: errorText(err),
      };
    }

    if (!mainOutcome) {
      if (step.action === 'click') {
        const postNavTab = await chrome.tabs.get(tabId).catch(() => null);
        if (
          postNavTab &&
          (postNavTab.url !== preNavTab?.url || postNavTab.status === 'loading')
        ) {
          mainOutcome = { ok: true, value: 'click (triggered page navigation)' };
        }
      } else if (step.action === 'choose_option') {
        await new Promise((r) => setTimeout(r, 120));
        const retryPrep = await runPrep().catch(() => null);
        if (retryPrep?.found) {
          mainOutcome = await runMainAction(false, false).catch(() => undefined);
        }
      }
      if (!mainOutcome) {
        mainOutcome = {
          ok: false,
          error:
            'MAIN-world script returned empty result (possible modal/view unmount or page CSP).',
        };
      }
    }

    if (!mainOutcome.ok && isStopped()) {
      mainOutcome = { ok: false, error: errorText(null) };
    } else if (mainOutcome.blocked && guard) {
      try {
        const { blocked } = mainOutcome;
        const settled = await settleBlocked(guard, step.action, blocked === 'target' ? [prep.label] : []);
        if (blocked === 'option' || (blocked === 'list' && settled === 'clicked')) listOpenAt = i;
        if (settled === 'retry' || blocked === 'list') {
          i -= 1; // finds the target again and checks that it is still the same
          continue;
        }
        mainOutcome = { ok: true, value: 'realClick' };
      } catch (err) {
        mainOutcome = { ok: false, error: errorText(err) };
      }
    }

    if (given.action === 'set_date' && mainOutcome.ok) {
      // The mask or the component may have refused or changed the date: only what the field shows counts.
      try {
        const iso = given.value ?? '';
        const left = await waitForDate(iso, step.value);
        if (left.ok) mainOutcome = { ok: true, value: left.shown };
        else if (dateCalendar) mainOutcome = { ok: true, value: await pickInCalendar(iso, prep) };
        else mainOutcome = { ok: false, error: dateNotTaken(iso, left.shown) };
      } catch (err) {
        mainOutcome = { ok: false, error: errorText(err) };
      }
    }

    const ok = Boolean(mainOutcome.ok);
    if (!ok) {
      allOk = false;
    }
    stepResults.push({
      index: i,
      action: given.action,
      ok,
      label: prep.label,
      value: readableValue(mainOutcome.value),
      error: ok
        ? mainOutcome.error
        : mainOutcome.error || `Step "${step.action}" failed without details.`,
    });

    if (!ok && (refused || stopOnError)) {
      break;
    }
  }

  return {
    allOk,
    ...(refused ? { refused } : {}),
    steps: stepResults,
    lastCoords,
    cdpMs: cdpMsTotal > 0 ? cdpMsTotal : undefined,
    ...(waitedMsTotal > 0 ? { waitedMs: waitedMsTotal } : {}),
    ...(waitEarlyCount > 0 ? { waitEarlyCount } : {}),
    ...(waitTimeoutCount > 0 ? { waitTimeoutCount } : {}),
    ...(lastWaitReason ? { lastWaitReason } : {}),
    ...(autoMaskFallbacks > 0 ? { autoMaskFallbacks } : {}),
    ...(backendFastPath > 0 ? { backendFastPath } : {}),
  };
}

export async function resolveUploadTarget(
  tabId: number,
  locator: { ref?: string; selector?: string; index?: number; textMatch?: string }
): Promise<UploadTargetInfo> {
  await assertTabInManagedGroup(tabId);
  const markerId = crypto.randomUUID();
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (
      loc: { ref?: string; selector?: string; index?: number; textMatch?: string },
      marker: string
    ) => {
      const w = window as unknown as GuardedWindow & { __agyRefs?: Map<string, Element> };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();

      const norm = (s: string): string =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

      const normalizeLocator = (
        rawSel?: string,
        rawTxt?: string
      ): { selector?: string; textMatch?: string } => {
        const sel = rawSel ? rawSel.trim() : '';
        const txt = rawTxt ? rawTxt.trim() : '';
        if (!sel) return { selector: undefined, textMatch: txt || undefined };
        const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
        if (textPrefix) {
          const extracted = (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
          return { selector: undefined, textMatch: txt || extracted || undefined };
        }
        const pseudoMatch =
          /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(sel);
        if (pseudoMatch) {
          const baseCss = (pseudoMatch[1] || '').trim();
          const extracted = (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
          return { selector: baseCss || undefined, textMatch: txt || extracted || undefined };
        }
        return { selector: sel, textMatch: txt || undefined };
      };

      const SKIP_SHADOW_TAGS = new Set([
        'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
      ]);

      const queryAllDeep = (
        root: Document | Element | ShadowRoot,
        sel: string,
        maxNodes = 1500,
        forceShadow = false
      ): Element[] => {
        const out: Element[] = [];
        const seen = new Set<Element>();
        const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
          for (const m of nodeRoot.querySelectorAll(sel)) {
            if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
              continue;
            }
            if (!seen.has(m)) {
              seen.add(m);
              out.push(m);
              if (out.length >= maxNodes) return true;
            }
          }
          return false;
        };
        if (addMatches(root)) return out;
        if (out.length > 0 && !forceShadow) return out;
        const shadowRoots: ShadowRoot[] = [];
        const seenSr = new Set<ShadowRoot>();
        let walked = 0;
        const walkShadows = (startNode: Node | null, depth: number) => {
          if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
          const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
              const e = node as Element;
              return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            },
          });
          let cur: Node | null = tw.currentNode;
          if (cur && cur.nodeType === Node.ELEMENT_NODE) {
            walked += 1;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
          while ((cur = tw.nextNode()) !== null) {
            walked += 1;
            if (walked >= 12000 || shadowRoots.length >= 60) break;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
        };
        walkShadows(root === document ? document.body || document.documentElement : root, 0);
        for (const sr of shadowRoots) {
          if (addMatches(sr)) return out;
        }
        return out;
      };

      const getFileInputLabel = (el: Element): string => {
        const inputEl = el as HTMLInputElement;
        let lbl =
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          el.getAttribute('placeholder') ||
          '';
        if (!lbl && inputEl.id) {
          const rootNode = el.getRootNode() as Document | ShadowRoot;
          const associated =
            (rootNode && typeof rootNode.querySelector === 'function'
              ? rootNode.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`)
              : null) || document.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`);
          if (associated) lbl = associated.textContent || '';
        }
        if (!lbl) {
          const wrapLbl = el.closest('label');
          if (wrapLbl) lbl = wrapLbl.textContent || '';
        }
        lbl = cleanText(lbl);
        if (!lbl) {
          let ancestor = el.parentElement;
          for (let depth = 0; depth < 5 && ancestor; depth += 1) {
            if (ancestor.querySelectorAll('input[type="file"]').length !== 1) break;
            const heading = ancestor.querySelector(
              'h1,h2,h3,h4,h5,h6,label,strong,b,[class*="title"],[class*="label"]'
            );
            const txt = cleanText(
              (heading as HTMLElement | null)?.innerText ||
                (ancestor as HTMLElement).innerText ||
                ''
            );
            if (txt && txt.length >= 3) {
              lbl = txt;
              break;
            }
            ancestor = ancestor.parentElement;
          }
        }
        return lbl.slice(0, 120) || el.getAttribute('name') || el.id || 'file input';
      };

      const unwrapFileInput = (el: Element | null): HTMLInputElement | null => {
        if (!el || !el.isConnected) return null;
        if (
          el.tagName.toLowerCase() === 'input' &&
          ((el as HTMLInputElement).type || '').toLowerCase() === 'file'
        ) {
          return el as HTMLInputElement;
        }
        const nested = queryAllDeep(el, 'input[type="file"]', 5);
        if (nested.length === 1 && nested[0]) {
          return nested[0] as HTMLInputElement;
        }
        return null;
      };

      let targetInput: HTMLInputElement | null = null;
      if (loc.ref) {
        const refKey = loc.ref.trim();
        targetInput = unwrapFileInput(refs.get(refKey) || null);
        if (!targetInput) {
          targetInput = unwrapFileInput(w.__levitateGuard?.recoverRef(refKey) ?? null);
          if (targetInput) {
            refs.set(refKey, targetInput);
          }
        }
      }

      if (!targetInput) {
        const normLoc = normalizeLocator(loc.selector, loc.textMatch);
        if (normLoc.selector) {
          let matches: Element[] = [];
          try {
            matches = queryAllDeep(document, normLoc.selector);
          } catch {
            return {
              found: false,
              error: `Invalid CSS selector "${loc.selector}". Use standard CSS in "selector" and plain text in "textMatch".`,
            };
          }
          const unwrapped = matches
            .map((m) => unwrapFileInput(m))
            .filter((inp): inp is HTMLInputElement => Boolean(inp));
          if (normLoc.textMatch) {
            const needle = norm(normLoc.textMatch);
            const filtered = unwrapped.filter((inp) =>
              norm(getFileInputLabel(inp)).includes(needle)
            );
            if (typeof loc.index === 'number') {
              targetInput = filtered[loc.index] || null;
            } else {
              const exact = filtered.find((inp) => norm(getFileInputLabel(inp)) === needle);
              targetInput = exact || filtered[0] || null;
            }
          } else if (typeof loc.index === 'number') {
            targetInput = unwrapped[loc.index] || null;
          } else {
            targetInput = unwrapped[0] || null;
          }
        } else if (normLoc.textMatch) {
          const needle = norm(normLoc.textMatch);
          const allFileInputs = queryAllDeep(
            document,
            'input[type="file"]',
            500
          ) as HTMLInputElement[];
          let bestScore = 0;
          for (const inp of allFileInputs) {
            const lbl = norm(getFileInputLabel(inp));
            let score = 0;
            if (lbl === needle) score = 30;
            else if (lbl.startsWith(needle)) score = 20;
            else if (lbl.includes(needle)) score = 10;
            if (score > bestScore) {
              bestScore = score;
              targetInput = inp;
            }
          }
        }
      }

      if (!targetInput) {
        return {
          found: false,
          error: `File input target not found (${loc.ref || loc.selector || loc.textMatch || 'unspecified'}).`,
        };
      }

      targetInput.setAttribute('data-levitate-upload-target', marker);

      let rect = targetInput.getBoundingClientRect();
      if ((rect.width <= 1 || rect.height <= 1) && targetInput.parentElement) {
        rect = targetInput.parentElement.getBoundingClientRect();
      }
      if (rect.width > 0 && rect.height > 0) {
        (targetInput.parentElement || targetInput).scrollIntoView({
          block: 'center',
          inline: 'center',
          behavior: 'instant',
        });
        rect = (
          targetInput.getBoundingClientRect().width > 1
            ? targetInput
            : targetInput.parentElement || targetInput
        ).getBoundingClientRect();
      }

      return {
        found: true,
        marker,
        label: getFileInputLabel(targetInput),
        accept: targetInput.accept || '',
        multiple: Boolean(targetInput.multiple),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    },
    args: [locator, markerId],
  });

  return results[0]?.result || { found: false, error: 'Script execution failed' };
}

export async function finalizeUploadTarget(
  tabId: number,
  marker: string
): Promise<{ files: AttachedFileInfo[] }> {
  await assertTabInManagedGroup(tabId);
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (m: string) => {
      const sel = `input[data-levitate-upload-target="${m}"]`;
      let el = document.querySelector(sel) as HTMLInputElement | null;
      if (!el) {
        const SKIP = new Set(['SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'IMG']);
        const seenSr = new Set<ShadowRoot>();
        let walked = 0;
        const searchRoot = (start: Node | null, depth: number): HTMLInputElement | null => {
          if (!start || depth > 4 || walked >= 12000) return null;
          const tw = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
              const e = node as Element;
              return e.id === '__levitate_overlay_host' || SKIP.has(e.tagName)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            },
          });
          let cur: Node | null = tw.currentNode;
          while (cur) {
            walked += 1;
            if (walked >= 12000) break;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              const hit = sr.querySelector(sel) as HTMLInputElement | null;
              if (hit) return hit;
              const nested = searchRoot(sr, depth + 1);
              if (nested) return nested;
            }
            cur = tw.nextNode();
          }
          return null;
        };
        el = searchRoot(document.body || document.documentElement, 0);
      }
      if (!el) return { files: [] as Array<{ name: string; size: number; type: string }> };
      el.removeAttribute('data-levitate-upload-target');
      const files = Array.from(el.files || []).map((f) => ({
        name: f.name,
        size: f.size,
        type: f.type,
      }));
      return { files };
    },
    args: [marker],
  });
  return results[0]?.result || { files: [] };
}

export async function resolveTypeTarget(
  tabId: number,
  locator: { ref?: string; selector?: string; index?: number; textMatch?: string }
): Promise<TypeTargetInfo> {
  await assertTabInManagedGroup(tabId);
  const markerId = crypto.randomUUID();
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (
      loc: { ref?: string; selector?: string; index?: number; textMatch?: string },
      marker: string
    ) => {
      const w = window as unknown as GuardedWindow & { __agyRefs?: Map<string, Element> };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();

      const norm = (s: string): string =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

      const normalizeLocator = (
        rawSel?: string,
        rawTxt?: string
      ): { selector?: string; textMatch?: string } => {
        const sel = rawSel ? rawSel.trim() : '';
        const txt = rawTxt ? rawTxt.trim() : '';
        if (!sel) return { selector: undefined, textMatch: txt || undefined };
        const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
        if (textPrefix) {
          const extracted = (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
          return { selector: undefined, textMatch: txt || extracted || undefined };
        }
        const pseudoMatch =
          /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(sel);
        if (pseudoMatch) {
          const baseCss = (pseudoMatch[1] || '').trim();
          const extracted = (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
          return { selector: baseCss || undefined, textMatch: txt || extracted || undefined };
        }
        return { selector: sel, textMatch: txt || undefined };
      };

      const SKIP_SHADOW_TAGS = new Set([
        'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
      ]);

      const queryAllDeep = (
        root: Document | Element | ShadowRoot,
        sel: string,
        maxNodes = 1500,
        forceShadow = false
      ): Element[] => {
        const out: Element[] = [];
        const seen = new Set<Element>();
        const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
          for (const m of nodeRoot.querySelectorAll(sel)) {
            if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
              continue;
            }
            if (!seen.has(m)) {
              seen.add(m);
              out.push(m);
              if (out.length >= maxNodes) return true;
            }
          }
          return false;
        };
        if (addMatches(root)) return out;
        if (out.length > 0 && !forceShadow) return out;
        const shadowRoots: ShadowRoot[] = [];
        const seenSr = new Set<ShadowRoot>();
        let walked = 0;
        const walkShadows = (startNode: Node | null, depth: number) => {
          if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
          const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
              const e = node as Element;
              return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            },
          });
          let cur: Node | null = tw.currentNode;
          if (cur && cur.nodeType === Node.ELEMENT_NODE) {
            walked += 1;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
          while ((cur = tw.nextNode()) !== null) {
            walked += 1;
            if (walked >= 12000 || shadowRoots.length >= 60) break;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
        };
        walkShadows(root === document ? document.body || document.documentElement : root, 0);
        for (const sr of shadowRoots) {
          if (addMatches(sr)) return out;
        }
        return out;
      };

      const isVisible = (el: Element): boolean => {
        if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };

      const getElLabel = (el: Element): string => {
        const inputEl = el as HTMLInputElement;
        const isFormControl = el.matches(
          'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [role="textbox"], [contenteditable="true"]'
        );
        const readLiveLabelText = (node: Element): string => {
          if (!node.querySelector('input, select, textarea, button, option, mat-select')) {
            return cleanText((node as HTMLElement).innerText || node.textContent || '');
          }
          const parts: string[] = [];
          const walk = (n: Node) => {
            if (n.nodeType === Node.TEXT_NODE) {
              const t = cleanText(n.textContent || '');
              if (t) parts.push(t);
              return;
            }
            if (n.nodeType !== Node.ELEMENT_NODE) return;
            const elem = n as Element;
            if (elem.matches('input, select, textarea, button, option, mat-select, script, style')) {
              return;
            }
            for (const child of elem.childNodes) {
              walk(child);
            }
          };
          walk(node);
          return cleanText(parts.join(' '));
        };

        let lbl =
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          (isFormControl
              ? ''
              : (el as HTMLElement).innerText || (el.querySelector('textarea') ? '' : el.textContent) || '');
        if (!lbl) {
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            const rootNode = el.getRootNode() as Document | ShadowRoot;
            const parts = labelledBy
              .split(/\s+/)
              .map((id) => {
                const refNode =
                  (rootNode && typeof rootNode.querySelector === 'function'
                    ? rootNode.querySelector(`[id="${CSS.escape(id)}"]`)
                    : null) || document.getElementById(id);
                return refNode
                  ? cleanText((refNode as HTMLElement).innerText || refNode.textContent || '')
                  : '';
              })
              .filter(Boolean);
            if (parts.length > 0) lbl = parts.join(' ');
          }
        }
        if (!lbl && inputEl.id) {
          const rootNode = el.getRootNode() as Document | ShadowRoot;
          const associated =
            (rootNode && typeof rootNode.querySelector === 'function'
              ? rootNode.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`)
              : null) || document.querySelector(`label[for="${CSS.escape(inputEl.id)}"]`);
          if (associated) lbl = readLiveLabelText(associated);
        }
        if (!lbl) {
          const wrapLbl = el.closest('label');
          if (wrapLbl) lbl = readLiveLabelText(wrapLbl);
        }
        if (!lbl) {
          const uiWrap = el.closest(
            '.ant-radio-wrapper, .ant-checkbox-wrapper, .ant-radio-button-wrapper, .MuiFormControlLabel-root, mat-radio-button, mat-checkbox, .form-check'
          );
          if (uiWrap && uiWrap !== el) {
            lbl = readLiveLabelText(uiWrap);
          }
        }
        if (!lbl) {
          const fieldBox = el.closest(
            'mat-form-field, .mat-form-field, .mat-mdc-form-field, .MuiFormControl-root, .ant-form-item, .form-group, .field'
          );
          if (fieldBox) {
            const fieldLbl = fieldBox.querySelector(
              'mat-label, .mat-mdc-floating-label, label, .label, [class*="label"]'
            );
            if (fieldLbl && fieldLbl !== el) {
              lbl = readLiveLabelText(fieldLbl);
            }
          }
        }
        lbl = cleanText(lbl);
        if (!lbl && isFormControl) {
          const typeAttr = (el.getAttribute('type') || '').toLowerCase();
          const roleAttr = (el.getAttribute('role') || '').toLowerCase();
          if (typeAttr === 'radio' || typeAttr === 'checkbox' || roleAttr === 'radio' || roleAttr === 'checkbox') {
            const row = el.closest('tr, [role="row"]');
            if (row) {
              const cells = Array.from(row.querySelectorAll('td, [role="cell"]'))
                .map((cell) => readLiveLabelText(cell))
                .filter(Boolean);
              if (cells.length > 0) {
                lbl = cleanText(cells.join(' · ')).slice(0, 80);
              }
            }
          }
        }
        if (!lbl && isFormControl) {
          const ctrlVal = cleanText('value' in el ? String(inputEl.value || '') : '');
          const isValidCand = (cand: string): boolean =>
            Boolean(cand) && cand.length <= 100 && (!ctrlVal || norm(cand) !== norm(ctrlVal));
          const controlSelector =
            'input:not([type="hidden"]), textarea, select, mat-select, [role="combobox"], [contenteditable="true"]';
          let prev = el.previousElementSibling;
          while (prev) {
            if (!prev.matches(controlSelector) && prev.querySelectorAll(controlSelector).length === 0) {
              const cand = readLiveLabelText(prev);
              if (isValidCand(cand)) {
                lbl = cand;
                break;
              }
            }
            prev = prev.previousElementSibling;
          }
          if (!lbl) {
            const inputName = el.getAttribute('name') || '';
            const inputTypeAttr = (el.getAttribute('type') || '').toLowerCase();
            let ancestor = el.parentElement;
            for (let depth = 0; depth < 3 && ancestor; depth += 1) {
              if (ancestor === document.body || ancestor === document.documentElement) break;
              const nestedCtrls = Array.from(ancestor.querySelectorAll(controlSelector)).filter((c) =>
                isVisible(c)
              );
              const singleControl = nestedCtrls.length <= 1;
              const singleRadioGroup =
                inputTypeAttr === 'radio' &&
                Boolean(inputName) &&
                nestedCtrls.length > 1 &&
                nestedCtrls.every(
                  (c) =>
                    c.tagName.toLowerCase() === 'input' &&
                    (c.getAttribute('type') || '').toLowerCase() === 'radio' &&
                    c.getAttribute('name') === inputName
                );
              if (!singleControl && !singleRadioGroup) break;
              for (const tagEl of ancestor.querySelectorAll(
                'label, legend, p, span, strong, b, h1, h2, h3, h4, h5, h6, div'
              )) {
                if (tagEl === el || el.contains(tagEl) || tagEl.contains(el)) continue;
                if (!(el.compareDocumentPosition(tagEl) & Node.DOCUMENT_POSITION_PRECEDING)) continue;
                const cand = readLiveLabelText(tagEl);
                if (isValidCand(cand)) {
                  lbl = cand;
                  break;
                }
              }
              if (!lbl) {
                const cand = readLiveLabelText(ancestor);
                if (isValidCand(cand)) lbl = cand;
              }
              if (lbl) break;
              ancestor = ancestor.parentElement;
            }
          }
        }
        if (!lbl) {
          lbl = el.getAttribute('name') || '';
        }
        return cleanText(lbl).slice(0, 100);
      };

      let el: Element | null = null;
      if (loc.ref) {
        const refKey = loc.ref.trim();
        const refEl = refs.get(refKey);
        el = refEl && refEl.isConnected ? refEl : null;
        if (!el) {
          el = w.__levitateGuard?.recoverRef(refKey) ?? null;
          if (el) refs.set(refKey, el);
        }
      }

      if (!el) {
        const normLoc = normalizeLocator(loc.selector, loc.textMatch);
        if (normLoc.selector) {
          let matches: Element[] = [];
          try {
            matches = queryAllDeep(document, normLoc.selector);
          } catch {
            return {
              found: false,
              error: `Invalid CSS selector "${loc.selector}". Use standard CSS in "selector" and plain text in "textMatch".`,
            };
          }
          const visible = matches.filter((m) => isVisible(m));
          const pool = visible.length > 0 ? visible : matches;
          if (normLoc.textMatch) {
            const needle = norm(normLoc.textMatch);
            const filtered = pool.filter((m) => norm(getElLabel(m)).includes(needle));
            if (typeof loc.index === 'number') {
              el = filtered[loc.index] || null;
            } else {
              el = filtered.find((m) => norm(getElLabel(m)) === needle) || filtered[0] || null;
            }
          } else if (typeof loc.index === 'number') {
            el = pool[loc.index] || null;
          } else {
            el = pool[0] || null;
          }
        } else if (normLoc.textMatch) {
          const needle = norm(normLoc.textMatch);
          for (const lbl of queryAllDeep(document, 'label, mat-label')) {
            if (!isVisible(lbl)) continue;
            const lTxt = norm(cleanText((lbl as HTMLElement).innerText || lbl.textContent || ''));
            if (lTxt === needle || lTxt.includes(needle)) {
              if (lbl.tagName.toLowerCase() === 'label') {
                const ctrl = (lbl as HTMLLabelElement).control;
                if (ctrl && ctrl.isConnected) {
                  el = ctrl;
                  break;
                }
                const nested = lbl.querySelector('input, textarea, select');
                if (nested) {
                  el = nested;
                  break;
                }
              }
              const fieldBox = lbl.closest(
                'mat-form-field, .mat-form-field, .mat-mdc-form-field, .form-group, .field'
              );
              if (fieldBox) {
                const ctrls = fieldBox.querySelectorAll(
                  'input:not([type="hidden"]), textarea, select'
                );
                if (ctrls.length === 1 && ctrls[0]) {
                  el = ctrls[0];
                  break;
                }
              }
            }
          }
          if (!el) {
            const inputs = queryAllDeep(
              document,
              'input:not([type="hidden"]), textarea, [contenteditable="true"], [role="textbox"], [role="combobox"]'
            ).filter((m) => isVisible(m));
            let bestScore = 0;
            for (const candidate of inputs) {
              const txt = norm(getElLabel(candidate));
              let score = 0;
              if (txt === needle) score = 30;
              else if (txt.startsWith(needle)) score = 20;
              else if (txt.includes(needle)) score = 10;
              if (score > bestScore) {
                bestScore = score;
                el = candidate;
              }
            }
          }
        }
      }

      if (!el) {
        return {
          found: false,
          error: `Type target not found (${loc.ref || loc.selector || loc.textMatch || 'unspecified'}).`,
        };
      }

      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      (el as HTMLElement).focus();
      el.setAttribute('data-levitate-type-target', marker);

      const tag = el.tagName.toLowerCase();
      const rect = el.getBoundingClientRect();
      return {
        found: true,
        marker,
        label: getElLabel(el) || loc.textMatch || loc.selector || loc.ref || tag,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    },
    args: [locator, markerId],
  });

  return results[0]?.result || { found: false, error: 'Script execution failed' };
}

export async function readTaggedTypeValue(
  tabId: number,
  marker: string
): Promise<string | undefined> {
  try {
    await assertTabInManagedGroup(tabId);
    return await runWithGuard(
      tabId,
      (m: string) => {
        const guard = (window as unknown as GuardedWindow).__levitateGuard;
        if (!guard) return 'levitate:guard-missing' as const;
        const sel = `[data-levitate-type-target="${m}"]`;
        let el = document.querySelector(sel);
        if (!el) {
          const SKIP = new Set(['SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'IMG']);
          const seenSr = new Set<ShadowRoot>();
          let walked = 0;
          const searchRoot = (start: Node | null, depth: number): Element | null => {
            if (!start || depth > 4 || walked >= 12000) return null;
            const tw = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT, {
              acceptNode(node) {
                const e = node as Element;
                return e.id === '__levitate_overlay_host' || SKIP.has(e.tagName)
                  ? NodeFilter.FILTER_REJECT
                  : NodeFilter.FILTER_ACCEPT;
              },
            });
            let cur: Node | null = tw.currentNode;
            while (cur) {
              walked += 1;
              if (walked >= 12000) break;
              const sr = (cur as Element).shadowRoot;
              if (sr && !seenSr.has(sr)) {
                seenSr.add(sr);
                const hit = sr.querySelector(sel);
                if (hit) return hit;
                const nested = searchRoot(sr, depth + 1);
                if (nested) return nested;
              }
              cur = tw.nextNode();
            }
            return null;
          };
          el = searchRoot(document.body || document.documentElement, 0);
        }
        if (!el) return undefined;
        el.removeAttribute('data-levitate-type-target');
        if ('value' in el) return guard.valueOf(el);
        return (el.textContent || '').replace(/\s+/g, ' ').trim();
      },
      [marker]
    );
  } catch {
    return undefined;
  }
}

export async function resolveClickTarget(
  tabId: number,
  locator: { ref?: string; selector?: string; index?: number; textMatch?: string },
  inspect: boolean
): Promise<ResolvedElementInfo> {
  await assertTabInManagedGroup(tabId);
  const result = await runWithGuard(
    tabId,
    (
      loc: { ref?: string; selector?: string; index?: number; textMatch?: string },
      wantTarget: boolean
    ) => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (wantTarget && !guard) return 'levitate:guard-missing' as const;
      const w = window as unknown as { __agyRefs?: Map<string, Element> };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();

      const norm = (s: string): string =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

      const normalizeLocator = (
        rawSel?: string,
        rawTxt?: string
      ): { selector?: string; textMatch?: string } => {
        const sel = rawSel ? rawSel.trim() : '';
        const txt = rawTxt ? rawTxt.trim() : '';
        if (!sel) return { selector: undefined, textMatch: txt || undefined };
        const textPrefix = /^text\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/i.exec(sel);
        if (textPrefix) {
          const extracted = (textPrefix[1] ?? textPrefix[2] ?? textPrefix[3] ?? '').trim();
          return { selector: undefined, textMatch: txt || extracted || undefined };
        }
        const pseudoMatch =
          /^(.*?):(?:has-text|contains)\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*$/i.exec(sel);
        if (pseudoMatch) {
          const baseCss = (pseudoMatch[1] || '').trim();
          const extracted = (pseudoMatch[2] ?? pseudoMatch[3] ?? pseudoMatch[4] ?? '').trim();
          return { selector: baseCss || undefined, textMatch: txt || extracted || undefined };
        }
        return { selector: sel, textMatch: txt || undefined };
      };

      const SKIP_SHADOW_TAGS = new Set([
        'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
      ]);

      const queryAllDeep = (
        root: Document | Element | ShadowRoot,
        sel: string,
        maxNodes = 1500,
        forceShadow = false
      ): Element[] => {
        const out: Element[] = [];
        const seen = new Set<Element>();
        const addMatches = (nodeRoot: Document | Element | ShadowRoot): boolean => {
          for (const m of nodeRoot.querySelectorAll(sel)) {
            if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) {
              continue;
            }
            if (!seen.has(m)) {
              seen.add(m);
              out.push(m);
              if (out.length >= maxNodes) return true;
            }
          }
          return false;
        };
        if (addMatches(root)) return out;
        if (out.length > 0 && !forceShadow) return out;
        const shadowRoots: ShadowRoot[] = [];
        const seenSr = new Set<ShadowRoot>();
        let walked = 0;
        const walkShadows = (startNode: Node | null, depth: number) => {
          if (!startNode || depth > 4 || shadowRoots.length >= 60 || walked >= 12000) return;
          const tw = document.createTreeWalker(startNode, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
              const e = node as Element;
              return e.id === '__levitate_overlay_host' || SKIP_SHADOW_TAGS.has(e.tagName)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            },
          });
          let cur: Node | null = tw.currentNode;
          if (cur && cur.nodeType === Node.ELEMENT_NODE) {
            walked += 1;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
          while ((cur = tw.nextNode()) !== null) {
            walked += 1;
            if (walked >= 12000 || shadowRoots.length >= 60) break;
            const sr = (cur as Element).shadowRoot;
            if (sr && !seenSr.has(sr)) {
              seenSr.add(sr);
              shadowRoots.push(sr);
              walkShadows(sr, depth + 1);
            }
          }
        };
        walkShadows(root === document ? document.body || document.documentElement : root, 0);
        for (const sr of shadowRoots) {
          if (addMatches(sr)) return out;
        }
        return out;
      };

      const isVisible = (el: Element): boolean => {
        if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };

      const getElLabel = (el: Element): string =>
        cleanText(
          el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.getAttribute('placeholder') ||
            // The text of a <textarea> is its content, which may be a secret.
            (el.tagName === 'TEXTAREA'
              ? ''
              : (el as HTMLElement).innerText || (el.querySelector('textarea') ? '' : el.textContent)) ||
            el.getAttribute('name') ||
            ''
        ).slice(0, 100);

      const getElSearchBlob = (el: Element): string => {
        const primary = getElLabel(el);
        const aria = cleanText(el.getAttribute('aria-label') || '');
        const titleA = cleanText(el.getAttribute('title') || '');
        const inner = cleanText((el as HTMLElement).innerText || el.textContent || '');
        const matIcon = el.querySelector('mat-icon, .material-icons, .material-symbols-outlined');
        const iconTxt = matIcon ? cleanText(matIcon.textContent || '') : '';
        const iconEl = el.querySelector('[class*="fa-"], [class*="lucide-"], [class*="bi-"]');
        let iconCls = '';
        if (iconEl) {
          const hitCls = Array.from(iconEl.classList).find((c) =>
            /^(?:fa|lucide|bi)-[a-z0-9-]+$/i.test(c)
          );
          if (hitCls) iconCls = hitCls.replace(/^(?:fa|lucide|bi)-/i, '');
        }
        return cleanText([primary, aria, titleA, inner, iconTxt, iconCls].filter(Boolean).join(' '));
      };

      let el: Element | null = null;
      if (loc.ref) {
        const refKey = loc.ref.trim();
        const refEl = refs.get(refKey);
        if (refEl && refEl.isConnected) {
          el = refEl;
        } else {
          el = guard?.recoverRef(refKey) ?? null;
          if (el) refs.set(refKey, el);
        }
      }

      if (!el) {
        const normLoc = normalizeLocator(loc.selector, loc.textMatch);
        if (normLoc.selector) {
          let matches: Element[] = [];
          try {
            matches = queryAllDeep(document, normLoc.selector);
          } catch {
            return {
              found: false,
              error: `Invalid CSS selector "${loc.selector}". Use standard CSS in "selector" and plain text in "textMatch".`,
            };
          }
          const visible = matches.filter((m) => isVisible(m));
          const pool = visible.length > 0 ? visible : matches;
          if (normLoc.textMatch) {
            const needle = norm(normLoc.textMatch);
            const filtered = pool.filter((m) => norm(getElLabel(m)).includes(needle));
            if (typeof loc.index === 'number') {
              el = filtered[loc.index] || null;
            } else {
              el = filtered.find((m) => norm(getElLabel(m)) === needle) || filtered[0] || null;
            }
          } else if (typeof loc.index === 'number') {
            el = pool[loc.index] || null;
          } else {
            el = pool[0] || null;
          }
        } else if (normLoc.textMatch) {
          const needle = norm(normLoc.textMatch);
          const clickableSel =
            'button, a[href], a[role="button"], a, [role="button"], [role="link"], [role="tab"], [role="menuitem"], input[type="submit"], input[type="button"], [tabindex]:not([tabindex="-1"]), summary';
          const scoreClickables = (candidates: Element[]): Element | null => {
            let best: Element | null = null;
            let bestScore = 0;
            for (const candidate of candidates) {
              const txt = norm(getElLabel(candidate));
              const blob = norm(getElSearchBlob(candidate));
              if (!txt && !blob) continue;
              let score = 0;
              if (txt === needle) score = 30;
              else if (txt && txt.startsWith(needle)) score = 20;
              else if (txt && txt.includes(needle)) score = 10;
              else if (blob === needle) score = 26;
              else if (blob.includes(needle)) score = 12;
              if (score > bestScore) {
                bestScore = score;
                best = candidate;
              }
            }
            return best;
          };
          el = scoreClickables(
            queryAllDeep(document, clickableSel, 1500, false).filter((m) => isVisible(m))
          );
          if (!el) {
            el = scoreClickables(
              queryAllDeep(document, clickableSel, 1500, true).filter((m) => isVisible(m))
            );
          }
          if (!el && (needle === 'close' || needle === 'fechar' || needle === 'x')) {
            const modalCloseSel =
              '[role="dialog"] [mat-dialog-close], mat-dialog-container [mat-dialog-close], [role="dialog"] button[aria-label*="close" i], [role="dialog"] button[aria-label*="fechar" i], .ant-modal-close, .MuiDialog-root button[aria-label*="close" i], .modal.show .btn-close, .modal.show button.close';
            el = queryAllDeep(document, modalCloseSel, 20).find((m) => isVisible(m)) || null;
          }
          if (!el) {
            const broadSel =
              'label, li, [onclick], [class*="card"], [class*="option"], [class*="btn"], [class*="button"], [class*="item"], [class*="tab"], [class*="chip"], [class*="tile"], [class*="select"], div, span, p, h1, h2, h3, h4, h5, h6';
            const vw = Math.max(window.innerWidth || 0, 1);
            const vh = Math.max(window.innerHeight || 0, 1);
            const scanFallback = (forceShadow: boolean): Element | null => {
              let best: Element | null = null;
              let bestScore = 0;
              for (const candidate of queryAllDeep(document, broadSel, 2000, forceShadow)) {
                const cTag = candidate.tagName.toLowerCase();
                if (cTag === 'body' || cTag === 'html' || cTag === 'main' || cTag === 'section' || cTag === 'form') {
                  continue;
                }
                if (!isVisible(candidate)) continue;
                const cRect = candidate.getBoundingClientRect();
                if (cRect.width > vw * 0.9 && cRect.height > vh * 0.9) continue;
                const rawTxt = getElLabel(candidate);
                if (!rawTxt || rawTxt.length > 220) continue;
                const txt = norm(rawTxt);
                let score = txt === needle ? 30 : txt.startsWith(needle) ? 20 : txt.includes(needle) ? 10 : 0;
                if (score === 0) continue;
                let ptrBonus = 0;
                try {
                  if (window.getComputedStyle(candidate).cursor === 'pointer') {
                    ptrBonus = 15;
                  } else if (
                    (candidate.parentElement &&
                      window.getComputedStyle(candidate.parentElement).cursor === 'pointer') ||
                    (candidate.parentElement?.parentElement &&
                      window.getComputedStyle(candidate.parentElement.parentElement).cursor ===
                        'pointer')
                  ) {
                    ptrBonus = 8;
                  }
                } catch {}
                score += ptrBonus;
                if (cTag === 'label' || cTag === 'li' || candidate.hasAttribute('onclick')) score += 6;
                if (rawTxt.length <= needle.length + 12) score += 5;
                for (const child of candidate.children) {
                  if (!isVisible(child)) continue;
                  const chTxt = norm(getElLabel(child));
                  if (chTxt && chTxt.includes(needle)) {
                    score -= 12;
                    break;
                  }
                }
                if (score > bestScore) {
                  bestScore = score;
                  best = candidate;
                }
              }
              return best;
            };
            el = scanFallback(false) || scanFallback(true);
          }
        }
      }

      if (!el || !el.isConnected) {
        return {
          found: false,
          error: `Click target not found (${loc.ref || loc.selector || loc.textMatch || 'unspecified'}).`,
        };
      }

      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      const x = Math.round(rect.left + rect.width / 2);
      const y = Math.round(rect.top + rect.height / 2);
      return {
        found: true,
        x,
        y,
        tagName: tag,
        label: getElLabel(el) || loc.textMatch || loc.selector || loc.ref || tag,
        // The click is the mouse's: what counts is what is under the point, which may not be this element.
        target: wantTarget ? guard?.inspectPoint(x, y) : undefined,
      };
    },
    [locator, inspect]
  );
  return result || { found: false, error: 'Script execution failed' };
}

/**
 * Animated scroll only with the tab in view: nobody sees the other one, and Chrome sometimes loses the
 * animation.
 */
export async function scrollPage(
  tabId: number,
  direction: 'up' | 'down' | 'left' | 'right',
  amount: number,
  ref: string | undefined,
  inView: boolean
): Promise<void> {
  await assertTabInManagedGroup(tabId);
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (dir: string, dist: number, targetRef: string | null, behavior: ScrollBehavior) => {
      const dx = dir === 'left' ? -dist : dir === 'right' ? dist : 0;
      const dy = dir === 'up' ? -dist : dir === 'down' ? dist : 0;
      const w = window as unknown as { __agyRefs?: Map<string, Element> };
      const el = targetRef ? w.__agyRefs?.get(targetRef) : null;
      if (el) {
        el.scrollBy({ left: dx, top: dy, behavior });
      } else {
        window.scrollBy({ left: dx, top: dy, behavior });
      }
    },
    args: [direction, amount, ref || null, inView ? 'smooth' : 'instant'],
  });
}

export async function checkConditionInTab(
  tabId: number,
  selector?: string,
  text?: string
): Promise<boolean> {
  await assertTabInManagedGroup(tabId);
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel: string | null, txt: string | null) => {
      if (sel && !document.querySelector(sel)) {
        return false;
      }
      if (txt) {
        const bodyText = document.body?.innerText || '';
        if (!bodyText.includes(txt)) {
          return false;
        }
      }
      return true;
    },
    args: [selector || null, text || null],
  });
  return Boolean(results[0]?.result);
}

export interface ViewportMetrics {
  width: number;
  height: number;
  devicePixelRatio: number;
  scrollX: number;
  scrollY: number;
}

export async function getViewportMetrics(tabId: number): Promise<ViewportMetrics> {
  await assertTabInManagedGroup(tabId);
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
      }),
    });
    return (
      results[0]?.result || { width: 1280, height: 800, devicePixelRatio: 1, scrollX: 0, scrollY: 0 }
    );
  } catch {
    return { width: 1280, height: 800, devicePixelRatio: 1, scrollX: 0, scrollY: 0 };
  }
}

export async function getElementClipRect(
  tabId: number,
  selector: string
): Promise<{
  found: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  docX?: number;
  docY?: number;
  error?: string;
}> {
  await assertTabInManagedGroup(tabId);
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (rawSel: string) => {
      const SKIP_SHADOW_TAGS = new Set([
        'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
      ]);
      const isVisible = (el: Element): boolean => {
        if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1) return false;
        const st = window.getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none';
      };
      const queryAllDeep = (root: Document | Element | ShadowRoot, qSel: string): Element[] => {
        const out: Element[] = [];
        try {
          for (const m of root.querySelectorAll(qSel)) {
            if (m.id === '__levitate_overlay_host' || m.closest('#__levitate_overlay_host')) continue;
            out.push(m);
          }
        } catch {
          return out;
        }
        if (out.length > 0) return out;
        const tw = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
        let cur: Node | null = tw.currentNode;
        let count = 0;
        while (cur && count < 8000) {
          count += 1;
          const elem = cur as Element;
          if (!SKIP_SHADOW_TAGS.has(elem.tagName) && elem.shadowRoot && elem.id !== '__levitate_overlay_host') {
            for (const m of elem.shadowRoot.querySelectorAll(qSel)) out.push(m);
            if (out.length > 0) return out;
          }
          cur = tw.nextNode();
        }
        return out;
      };

      const sel = rawSel.trim();
      let matches: Element[];
      try {
        document.querySelectorAll(sel);
        matches = queryAllDeep(document, sel);
      } catch (err) {
        return {
          found: false,
          error: `Invalid CSS selector "${sel}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const target = matches.find((el) => isVisible(el));
      if (!target) {
        return { found: false, error: `No visible element matched selector "${sel}".` };
      }
      target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const rect = target.getBoundingClientRect();
      return {
        found: true,
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        docX: Math.max(0, Math.round(rect.left + (window.scrollX || 0))),
        docY: Math.max(0, Math.round(rect.top + (window.scrollY || 0))),
      };
    },
    args: [selector],
  });
  return results[0]?.result || { found: false, error: `Failed to locate selector "${selector}".` };
}

export async function inspectPointElement(
  tabId: number,
  x: number,
  y: number,
  inspect: boolean
): Promise<{ hit: string; target?: TargetInfo } | undefined> {
  try {
    await assertTabInManagedGroup(tabId);
    return await runWithGuard(
      tabId,
      (px: number, py: number, wantTarget: boolean) => {
        const guard = (window as unknown as GuardedWindow).__levitateGuard;
        if (wantTarget && !guard) return 'levitate:guard-missing' as const;
        const el = document.elementFromPoint(px, py);
        if (!el) return undefined;
        const tag = el.tagName.toLowerCase();
        const idPart = el.id ? `#${el.id}` : '';
        const clsPart = Array.from(el.classList).slice(0, 2).map((c) => `.${c}`).join('');
        // The text of a <textarea> is its content, which may be a secret.
        const isArea = tag === 'textarea' || el.querySelector('textarea') !== null;
        const text = ((el as HTMLElement).innerText || (isArea ? '' : el.textContent) || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 50);
        const target = wantTarget ? guard?.inspectPoint(px, py) : undefined;
        const shown = text || target?.label.slice(0, 50) || '';
        return { hit: `${tag}${idPart}${clsPart}${shown ? ` "${shown}"` : ''}`, target };
      },
      [x, y, inspect]
    );
  } catch {
    return undefined;
  }
}

/**
 * The pill with Stop sits over the top right corner of the page, where sites put cart and sign in. A real
 * click there would hit the pill, and the agent could even press its own Stop. Lets the point through while
 * `run` looks at it or clicks on it. The page is judged as it is underneath.
 */
export async function underPill<T>(tabId: number, x: number, y: number, run: () => Promise<T>): Promise<T> {
  // Taller than the pill will ever be: below it there is nothing to let through.
  if (y > 72) return run();
  const toggle = async (open: boolean): Promise<boolean> => {
    const results = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: (px: number, py: number, letThrough: boolean) => {
          const host = Object.hasOwn(window, '__levitateOverlay') ? (window as unknown as OverlayWindow).__levitateOverlay : undefined;
          const pill = host?.shadowRoot?.querySelector<HTMLElement>('.pill');
          if (!pill) return false;
          if (!letThrough) {
            pill.style.pointerEvents = '';
            return false;
          }
          const r = pill.getBoundingClientRect();
          if (px < r.left - 2 || px > r.right + 2 || py < r.top - 2 || py > r.bottom + 2) return false;
          pill.style.pointerEvents = 'none';
          return true;
        },
        args: [x, y, open],
      })
      .catch(() => []);
    return results[0]?.result === true;
  };
  const opened = await toggle(true);
  try {
    return await run();
  } finally {
    if (opened) await toggle(false);
  }
}

export async function setOverlayVisibility(
  tabId: number,
  visible: boolean
): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (isVisible: boolean) => {
        const host = Object.hasOwn(window, '__levitateOverlay') ? (window as unknown as OverlayWindow).__levitateOverlay : undefined;
        if (host) {
          host.style.visibility = isVisible ? 'visible' : 'hidden';
        }
      },
      args: [visible],
    });
  } catch {
    // Ignore tabs where scripting isn't allowed
  }
}

/**
 * Emergency stop inside the page: disarms the guard, without which no click passes, and notifies the wait
 * for list options, which runs in the page itself.
 */
export async function stopPageWork(tabId: number): Promise<void> {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        (window as unknown as GuardedWindow).__levitateGuard?.disarm();
        window.dispatchEvent(new Event('levitate:stop'));
      },
    })
    .catch(() => {});
}

/**
 * The right-click menu is a Chrome window: on a click in a hidden tab it appears over what the person is
 * using. Only it does not open; the page receives the whole click and decides first, with the event still
 * intact. Chrome already does not open a `<select>` list, calendar and suggestions while hidden.
 */
export async function muteContextMenu(tabId: number): Promise<void> {
  await assertTabInManagedGroup(tabId);
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      const done = new AbortController();
      window.addEventListener('contextmenu', (e) => e.preventDefault(), { signal: done.signal });
      setTimeout(() => done.abort(), 1500);
    },
  });
}

/**
 * Would the page ask for confirmation to leave ("unsaved changes")? Asks it without leaving, because Chrome
 * brings the tab to the front to show that dialog. It only shows it if someone has already used the page.
 * Its JavaScript receives the same event it would receive on leaving. A page stopped on a browser dialog
 * does not answer, and then leaving does not open another: the time limit says no.
 */
export async function asksBeforeLeaving(tabId: number): Promise<boolean> {
  await assertTabInManagedGroup(tabId);
  const answer = chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      if (!navigator.userActivation?.hasBeenActive) return false;
      const event = document.createEvent('BeforeUnloadEvent') as BeforeUnloadEvent;
      event.initEvent('beforeunload', false, true);
      window.dispatchEvent(event);
      return event.defaultPrevented || String(event.returnValue ?? '') !== '';
    },
  });
  const results = await Promise.race([
    answer,
    new Promise<[]>((resolve) => setTimeout(() => resolve([]), 500)),
  ]);
  return results.some((r) => r.result === true);
}

/** What the page shows while the agent works. `part`: position in the batch, only when there is one. */
export interface OverlayNotice {
  /** Only what kind of action it is: the page can read this notice, so no field name or value goes in. */
  what: string;
  part?: readonly [index: number, total: number];
}

/** How the presence leaves the page: right away, or saying how the work ended. */
export type OverlayEnding = 'done' | 'stopped';

/** Kept on the element, in the isolated world: the page does not see these functions. */
interface OverlayHost extends HTMLElement {
  __levSay: (what: string, index: number, total: number) => void;
  /** Takes the cursor to a point and returns how long it takes to arrive. The trail ends later. */
  __levPoint: (x: number, y: number, ripple: boolean, maxMs: number) => number;
  __levLeave: (word: string) => void;
}

/**
 * The notice of this document, in the isolated world. It is never looked up by id: the page chooses its ids,
 * and `<form id><input name>` even passes for an element with our functions. Only an own property counts, for
 * the same reason: an id of the page also shows up as `window[id]`.
 */
type OverlayWindow = { __levitateOverlay?: OverlayHost };

export async function setTabActiveOverlay(
  tabId: number,
  active: boolean,
  notice: OverlayNotice = { what: '' },
  ending?: OverlayEnding
): Promise<void> {
  try {
    if (active) {
      await assertTabInManagedGroup(tabId);
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (show: boolean, what: string, index: number, total: number, stopLabel: string, endWord: string) => {
        const HOST_ID = '__levitate_overlay_host';
        const own = window as unknown as OverlayWindow;
        const host = Object.hasOwn(window, '__levitateOverlay') ? own.__levitateOverlay : undefined;
        if (!show) {
          if (host && endWord) host.__levLeave(endWord);
          else host?.remove();
          if (!endWord) own.__levitateOverlay = undefined;
          return;
        }
        if (host) {
          // The page may have taken it out: the same one comes back, never a second one.
          if (!host.isConnected) (document.documentElement || document.body).appendChild(host);
          host.style.visibility = 'visible';
          host.__levSay(what, index, total);
          return;
        }
        // Left by a version of the extension that is gone: nobody answers for it any more.
        for (const old of document.querySelectorAll(`#${HOST_ID}`)) {
          if (old.shadowRoot?.querySelector?.('.pill')) Element.prototype.remove.call(old);
        }

        const made = document.createElement('div') as unknown as OverlayHost;
        made.id = HOST_ID;
        made.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
        const shadow = made.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        // The amber of --agent and the dark theme of tokens.css, whatever the page is. Each piece has a
        // light and a dark outline, so one of the two always stands out from the page. The font is the one of
        // the system: offering ours to the sites would let any of them find out that the extension is there.
        style.textContent = `
          .frame, .glow { position: fixed; left: 0; right: 0; bottom: 0; pointer-events: none; }
          .frame {
            top: 0;
            box-sizing: border-box;
            border: 1.5px solid rgba(255, 201, 51, 0.8);
            box-shadow: inset 0 0 0 1px rgba(20, 21, 23, 0.42);
          }
          .glow {
            height: 64px;
            background: linear-gradient(to top, rgba(255, 190, 30, 0.55), rgba(255, 190, 30, 0.1) 40%, rgba(255, 190, 30, 0));
            opacity: 0.14;
          }
          .pill {
            position: fixed;
            top: 12px;
            right: 12px;
            display: flex;
            align-items: center;
            gap: 9px;
            overflow: hidden;
            box-sizing: border-box;
            max-width: calc(100vw - 24px);
            height: 36px;
            padding: 0 5px 0 11px;
            border: 1px solid rgba(241, 241, 239, 0.24);
            border-radius: 12px;
            background: #1d1f22;
            color: #f1f1ef;
            font: 400 12.5px/1 -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
            box-shadow: 0 0 0 1px rgba(20, 21, 23, 0.7), 0 8px 24px rgba(0, 0, 0, 0.28);
            pointer-events: auto;
            animation: levIn 220ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          .mark { position: relative; flex: none; width: 14px; height: 16px; }
          .mark::before {
            content: '';
            position: absolute;
            left: 3px;
            top: 4px;
            width: 8px;
            height: 8px;
            border-radius: 2px;
            background: #ffc933;
          }
          .mark::after {
            content: '';
            position: absolute;
            left: 0;
            right: 0;
            bottom: 1px;
            height: 1.5px;
            border-radius: 2px;
            background: rgba(241, 241, 239, 0.62);
          }
          .name { font-weight: 650; }
          .what { overflow: hidden; color: #b9bdc3; text-overflow: ellipsis; white-space: nowrap; line-height: 1.35; }
          .what:empty, .count:empty { display: none; }
          .count { flex: none; color: #b9bdc3; font-variant-numeric: tabular-nums; }
          /* Clear of the 12px corners, or the bar starts cut by the curve. */
          .bar {
            position: absolute;
            left: 12px;
            right: 12px;
            bottom: 0;
            height: 2px;
            background: #ffc933;
            opacity: 0;
            transform: scaleX(0);
            transform-origin: left;
          }
          .bar.on { opacity: 1; transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1); }
          .stop {
            flex: none;
            height: 26px;
            margin-left: 2px;
            padding: 0 11px;
            border: none;
            border-radius: 8px;
            background: #f1f1ef;
            color: #141517;
            font: inherit;
            font-weight: 650;
            cursor: pointer;
            transition: transform 90ms ease-out;
          }
          .stop:hover { background: #ffffff; }
          .stop:active { transform: scale(0.96); }
          .stop:focus-visible { outline: 2px solid #ffc933; outline-offset: 1px; }
          .cursor, .trail, .ripple { position: fixed; top: 0; left: 0; opacity: 0; pointer-events: none; }
          .cursor {
            margin: -3px 0 0 -4px;
            will-change: transform, opacity;
            transition: transform 130ms cubic-bezier(0.22, 1, 0.36, 1), opacity 100ms ease;
            filter: drop-shadow(0 3px 7px rgba(0, 0, 0, 0.38));
          }
          .cursor.visible { opacity: 1; }
          .trail {
            width: 7px;
            height: 7px;
            margin: 2px 0 0 1px;
            border-radius: 2px;
            background: #ffc933;
            box-shadow: 0 0 0 1px rgba(20, 21, 23, 0.4);
          }
          .ripple {
            width: 34px;
            height: 34px;
            margin: -17px 0 0 -17px;
            box-sizing: border-box;
            border: 2px solid #ffc933;
            border-radius: 50%;
            box-shadow: 0 0 0 1px rgba(20, 21, 23, 0.6), inset 0 0 0 1px rgba(20, 21, 23, 0.35);
          }
          .ripple.active { animation: levRipple 340ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
          .busy .glow { animation: levBreath 2.6s ease-in-out infinite alternate; }
          .busy .mark::before { animation: levFloat 900ms ease-in-out infinite alternate; }
          .leaving .pill { pointer-events: none; opacity: 0; transform: translateY(-10px); transition: transform 180ms ease-in 620ms, opacity 180ms ease-in 620ms; }
          .leaving .stop { display: none; }
          .leaving .pill { padding-right: 13px; }
          .leaving .frame, .leaving .glow, .leaving .cursor { opacity: 0; transition: opacity 260ms ease; }
          @keyframes levIn { from { opacity: 0; transform: translateY(-10px); } }
          @keyframes levBreath { from { opacity: 0.14; } to { opacity: 0.35; } }
          @keyframes levFloat { from { transform: translateY(0); } to { transform: translateY(-3px); } }
          @keyframes levRipple {
            from { opacity: 0.95; transform: translate3d(var(--rx), var(--ry), 0) scale(0.4); }
            to { opacity: 0; transform: translate3d(var(--rx), var(--ry), 0) scale(1.7); }
          }
          @media (prefers-reduced-motion: reduce) {
            .pill, .busy .glow, .busy .mark::before, .ripple.active { animation: none; }
            .busy .glow { opacity: 0.22; }
            .bar.on, .leaving .pill { transition: none; }
            .cursor { transition: opacity 100ms ease; }
          }
        `;

        const part = (tag: string, className: string, text = ''): HTMLElement => {
          const node = document.createElement(tag);
          node.className = className;
          node.textContent = text;
          return node;
        };
        const root = part('div', 'root');
        const pill = part('div', 'pill');
        const words = part('span', 'what');
        const count = part('span', 'count');
        const bar = part('span', 'bar');
        // Last on the row, which is held by its right side: the text may change, the button does not move.
        const stopBtn = part('button', 'stop', stopLabel) as HTMLButtonElement;
        stopBtn.type = 'button';
        // The page can reach this button and call click(): only a real click stops the work.
        stopBtn.addEventListener('click', (e) => {
          const at = e.detail > 0 ? { x: e.clientX, y: e.clientY } : null;
          if (e.isTrusted) chrome.runtime.sendMessage({ type: 'ui:emergency_stop', at });
        });
        // A press takes the focus, and with it the letters still being typed in the field.
        pill.addEventListener('mousedown', (e) => e.preventDefault());
        pill.append(part('span', 'mark'), part('span', 'name', 'Levitate'), words, count, stopBtn, bar);

        const cursor = part('div', 'cursor');
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 26 26');
        svg.setAttribute('width', '26');
        svg.setAttribute('height', '26');
        for (const [stroke, width] of [
          ['#141517', '4'],
          ['#f1f1ef', '2'],
        ] as const) {
          const arrow = document.createElementNS(svgNS, 'path');
          arrow.setAttribute('d', 'M4 2.5L21 12L13.4 14.5L9.8 22L4 2.5Z');
          arrow.setAttribute('fill', '#ffc933');
          arrow.setAttribute('stroke', stroke);
          arrow.setAttribute('stroke-width', width);
          arrow.setAttribute('stroke-linejoin', 'round');
          svg.appendChild(arrow);
        }
        cursor.append(svg);
        const ripple = part('div', 'ripple');
        const trail = [0, 1, 2].map(() => part('div', 'trail'));
        root.append(part('div', 'glow'), part('div', 'frame'), pill, ripple, ...trail, cursor);
        shadow.append(style, root);

        let idle: number | undefined;
        let leave: number | undefined;
        let rippling: number | undefined;
        let fading: number | undefined;
        let at: { x: number; y: number } | null = null;

        made.__levSay = (text, i, n) => {
          window.clearTimeout(leave);
          root.classList.remove('leaving');
          if (words.textContent !== text) words.textContent = text;
          count.textContent = n > 1 ? `${i}/${n}` : '';
          bar.classList.toggle('on', n > 1);
          bar.style.transform = `scaleX(${n > 1 ? i / n : 0})`;
          if (!text) return;
          // Moves only while something is being done: 10 s after the last action the page is still again.
          root.classList.add('busy');
          window.clearTimeout(idle);
          idle = window.setTimeout(() => root.classList.remove('busy'), 10_000);
        };

        made.__levPoint = (px, py, withRipple, maxMs) => {
          made.style.visibility = 'visible';
          const vw = Math.max(1, window.innerWidth);
          const vh = Math.max(1, window.innerHeight);
          const x = Math.max(0, Math.min(vw, Math.round(px)));
          const y = Math.max(0, Math.min(vh, Math.round(py)));
          const from = at ?? { x: Math.round(vw * 0.5), y: Math.round(vh * 0.5) };
          const distance = Math.hypot(x - from.x, y - from.y);
          const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          const ms = still || distance < 8 ? 0 : Math.min(maxMs, Math.max(Math.min(70, maxMs), Math.round(60 + distance * 0.11)));
          const place = (node: HTMLElement, to: { x: number; y: number }, scale = '') =>
            (node.style.transform = `translate3d(${to.x}px, ${to.y}px, 0)${scale}`);

          if (!cursor.classList.contains('visible')) {
            cursor.style.transitionDuration = '0ms, 100ms';
            place(cursor, from);
            void cursor.offsetWidth;
            cursor.classList.add('visible');
          }
          cursor.style.transitionDuration = `${ms}ms, 100ms`;
          place(cursor, { x, y });
          at = { x, y };

          if (ms > 0 && distance > 60) {
            // Each mark leaves from where the cursor was and arrives a little later than the one before.
            window.clearTimeout(fading);
            for (const [i, mark] of trail.entries()) {
              const size = ` scale(${1 - i * 0.24})`;
              mark.style.transition = 'none';
              mark.style.opacity = String(0.62 - i * 0.16);
              place(mark, from, size);
              void mark.offsetWidth;
              mark.style.transition = `transform ${ms + 90 * (i + 1)}ms cubic-bezier(0.3, 0.7, 0.4, 1), opacity 200ms ease`;
              place(mark, { x, y }, size);
            }
            fading = window.setTimeout(() => {
              for (const mark of trail) mark.style.opacity = '0';
            }, ms + 110);
          }

          window.clearTimeout(rippling);
          if (withRipple && !still) {
            rippling = window.setTimeout(() => {
              ripple.style.setProperty('--rx', `${x}px`);
              ripple.style.setProperty('--ry', `${y}px`);
              ripple.classList.remove('active');
              void ripple.offsetWidth;
              ripple.classList.add('active');
            }, Math.max(0, ms - 20));
          }
          return ms;
        };

        made.__levLeave = (word) => {
          if (root.classList.contains('leaving')) return;
          made.__levSay('', 0, 0);
          words.textContent = word;
          window.clearTimeout(idle);
          root.classList.remove('busy');
          root.classList.add('leaving');
          const gone = () => {
            made.remove();
            own.__levitateOverlay = undefined;
          };
          // In a hidden tab nobody sees it leave, and Chrome may hold the timer for many seconds.
          if (document.hidden) gone();
          else leave = window.setTimeout(gone, 820);
        };

        made.__levSay(what, index, total);
        own.__levitateOverlay = made;
        (document.documentElement || document.body).appendChild(made);
      },
      args: [
        active,
        notice.what,
        notice.part?.[0] ?? 0,
        notice.part?.[1] ?? 0,
        texts.chat.stop,
        ending ? texts.page[ending] : '',
      ],
    });
  } catch {
    // Ignore tabs where scripting isn't allowed (e.g. about:blank or mid-navigation)
  }
}

export async function animateVirtualCursor(
  tabId: number,
  x: number,
  y: number,
  mode: 'move' | 'click' | 'type' = 'click'
): Promise<number> {
  try {
    await assertTabInManagedGroup(tabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (tx: number, ty: number, withRipple: boolean) =>
        (Object.hasOwn(window, '__levitateOverlay') &&
          (window as unknown as OverlayWindow).__levitateOverlay?.__levPoint(tx, ty, withRipple, 150)) || 0,
      args: [x, y, mode !== 'move'],
    });
    return results[0]?.result ?? 0;
  } catch {
    return 0;
  }
}

export interface SomAnnotationItem {
  ref: string;
  role: string;
  label: string;
  x: number;
  y: number;
}

export async function renderSomAnnotations(tabId: number): Promise<SomAnnotationItem[]> {
  await assertTabInManagedGroup(tabId);
  const items = await runWithGuard(
    tabId,
    () => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (!guard) return 'levitate:guard-missing' as const;
      const SOM_ID = '__levitate_som_host';
      document.getElementById(SOM_ID)?.remove();

      const w = window as unknown as {
        __agyRefs?: Map<string, Element>;
        __agyElToRef?: WeakMap<Element, string>;
        __agyNextDRef?: number;
      };
      const refs = w.__agyRefs instanceof Map ? w.__agyRefs : new Map<string, Element>();
      const elToRef =
        w.__agyElToRef instanceof WeakMap ? w.__agyElToRef : new WeakMap<Element, string>();
      let nextDRef =
        typeof w.__agyNextDRef === 'number' && w.__agyNextDRef > 0 ? w.__agyNextDRef : 0;
      w.__agyRefs = refs;
      w.__agyElToRef = elToRef;

      const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();
      const vw = Math.max(1, window.innerWidth);
      const vh = Math.max(1, window.innerHeight);

      const sel = [
        'button',
        'input:not([type="hidden"])',
        'select',
        'textarea',
        'mat-select',
        'ng-select',
        '[role="button"]',
        '[role="combobox"]',
        '[role="tab"]',
        '[role="option"]',
        '[role="menuitem"]',
        '[role="checkbox"]',
        '[role="radio"]',
        'a[href]',
      ].join(', ');

      const host = document.createElement('div');
      host.id = SOM_ID;
      host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = `
        .som-box {
          position: fixed;
          border: 1.5px dashed rgba(251, 191, 36, 0.85);
          border-radius: 3px;
          box-sizing: border-box;
          pointer-events: none;
        }
        .som-tag {
          position: fixed;
          background: #111827;
          color: #fef08a;
          border: 1px solid #fbbf24;
          border-radius: 4px;
          padding: 1px 4px;
          font: 700 10px/1.15 ui-monospace, SFMono-Regular, Consolas, monospace;
          box-shadow: 0 1px 4px rgba(0, 0, 0, 0.55);
          white-space: nowrap;
          pointer-events: none;
        }
      `;
      shadow.appendChild(style);

      const items: Array<{ ref: string; role: string; label: string; x: number; y: number }> = [];
      const nodes = Array.from(document.querySelectorAll(sel));

      for (const el of nodes) {
        if (items.length >= 55) break;
        if (el.id === '__levitate_overlay_host' || el.closest('#__levitate_overlay_host')) continue;
        if (el.closest('[aria-hidden="true"], [inert]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        if (r.bottom <= 2 || r.right <= 2 || r.top >= vh - 2 || r.left >= vw - 2) continue;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;

        let refId = elToRef.get(el);
        if (!refId) {
          nextDRef += 1;
          refId = `d${nextDRef}`;
          w.__agyNextDRef = nextDRef;
          elToRef.set(el, refId);
        }
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || tag;
        const matIcon = el.querySelector('mat-icon, .material-icons');
        const lbl = clean(
          el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            el.getAttribute('title') ||
            (tag === 'input' || tag === 'select' || tag === 'textarea'
              ? ''
              : (el as HTMLElement).innerText || el.textContent || '') ||
            (matIcon ? matIcon.textContent || '' : '') ||
            el.getAttribute('name') ||
            tag
        ).slice(0, 60);

        refs.set(refId, el);
        guard.rememberRef(refId, el);

        const box = document.createElement('div');
        box.className = 'som-box';
        box.style.left = `${Math.max(0, Math.round(r.left))}px`;
        box.style.top = `${Math.max(0, Math.round(r.top))}px`;
        box.style.width = `${Math.round(r.width)}px`;
        box.style.height = `${Math.round(r.height)}px`;

        const badge = document.createElement('span');
        badge.className = 'som-tag';
        badge.textContent = refId;
        badge.style.left = `${Math.max(0, Math.min(vw - 32, Math.round(r.left)))}px`;
        badge.style.top = `${Math.max(0, Math.round(r.top) - 13)}px`;

        shadow.append(box, badge);
        items.push({
          ref: refId,
          role,
          label: lbl,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
        });
      }

      if (items.length > 0) {
        (document.documentElement || document.body).appendChild(host);
      }
      return items;
    },
    []
  ).catch(() => undefined);
  return items ?? [];
}

export async function clearSomAnnotations(tabId: number): Promise<void> {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        document.getElementById('__levitate_som_host')?.remove();
      },
    })
    .catch(() => {});
}
