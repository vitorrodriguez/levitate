import {
  envelopeMarkers,
  neutralizeEnvelopeTags,
  newEnvelopeId,
  wrapUntrustedWebContent,
  type ToolResult,
} from '@agy-chrome/shared';

/**
 * The executor's single way out to the agent. Inside the executor, page text travels as `PageText` (blocks)
 * or marked by `fromPage` (pieces in the middle of a summary or error). `sealResult` is the only place that
 * adds the envelope.
 */

/** Block of text that came from the page, not yet enveloped. */
export class PageText {
  constructor(
    readonly url: string,
    readonly title: string,
    readonly body: string
  ) {}
}

// Unicode noncharacters: they do not appear in real text. The functions injected into the page use the same
// values, written out.
const PAGE_START = '\uFDD0';
const PAGE_END = '\uFDD1';
const STRAY_MARKS = /[\uFDD0\uFDD1]/g;
const MARKED = /\uFDD0([^\uFDD0\uFDD1]*)\uFDD1/g;

/** Marks, inside a summary or error of ours, the piece that came from the page. */
export function fromPage(text: unknown): string {
  return `${PAGE_START}${String(text).replace(STRAY_MARKS, '')}${PAGE_END}`;
}

/** Text for the person (panel): the page content shows, without marks. */
export function forHuman(text: string): string {
  return text.replace(STRAY_MARKS, '');
}

/** Keys the MCP server returns as separate blocks; each carries its own envelope. */
const BLOCK_KEYS = new Set(['afterState', 'pageState', 'afterText', 'somLegend']);

export function sealResult(result: ToolResult): ToolResult {
  const id = newEnvelopeId();
  const { open, close } = envelopeMarkers(id);
  let noticeShown = false;

  const sealBlock = (block: PageText): string => {
    const notice = !noticeShown;
    noticeShown = true;
    return wrapUntrustedWebContent(block.url, block.title, block.body, { id, notice });
  };

  // On success the same text is already in `data`; on error it exists only here.
  const sealMessage = (message: string): string =>
    message.replace(MARKED, (_all, inner: string) =>
      result.ok && result.data !== undefined
        ? '…'
        : `${open}${neutralizeEnvelopeTags(inner)}${close}`
    );

  let hasText = false;
  const sealValue = (value: unknown): unknown => {
    if (value instanceof PageText) return sealBlock(value);
    if (typeof value === 'string') {
      hasText = true;
      return neutralizeEnvelopeTags(forHuman(value));
    }
    if (Array.isArray(value)) return value.map(sealValue);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [neutralizeEnvelopeTags(k), sealValue(v)])
      );
    }
    return value;
  };

  const sealData = (data: unknown): unknown => {
    if (data === undefined || data === null) return data;
    if (data instanceof PageText) return sealBlock(data);
    if (typeof data !== 'object') return sealValue(data);
    const fields = Array.isArray(data) ? { items: data } : (data as Record<string, unknown>);
    const inside: Array<[string, unknown]> = [];
    const blocks: Array<[string, unknown]> = [];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      (BLOCK_KEYS.has(key) ? blocks : inside).push([key, value]);
    }
    const sealedInside = Object.entries(sealValue(Object.fromEntries(inside)) as object);
    return Object.fromEntries([
      ...(hasText ? [['_begin', open] as const] : []),
      ...sealedInside,
      ...(hasText ? [['_end', close] as const] : []),
      ...blocks.map(([key, value]) => [key, sealValue(value)] as const),
    ]);
  };

  return {
    ...result,
    summary: sealMessage(result.summary),
    ...(result.error !== undefined ? { error: sealMessage(result.error) } : {}),
    ...(result.data !== undefined ? { data: sealData(result.data) } : {}),
  };
}
