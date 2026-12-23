/**
 * Small edits in a JSON-with-comments file that belongs to the person: only the bytes of one property
 * change, and the result is kept only if it reads as exactly what was meant.
 */
import { isDeepStrictEqual } from 'node:util';
import { isObject, type JsonObject } from './install-files.js';

interface Token {
  text: string;
  start: number;
  end: number;
}
interface Node {
  start: number;
  end: number;
  props?: { key: string; start: number; value: Node; comma?: Token; before?: Token }[];
}

const TOKEN = /(\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\r\n]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"/]+)/y;

function tokenize(text: string): Token[] | null {
  const tokens: Token[] = [];
  TOKEN.lastIndex = text.startsWith('\uFEFF') ? 1 : 0;
  while (TOKEN.lastIndex < text.length) {
    const start = TOKEN.lastIndex;
    const found = TOKEN.exec(text);
    if (!found) return null;
    if (found[2] !== undefined) tokens.push({ text: found[2], start, end: TOKEN.lastIndex });
  }
  return tokens;
}

/** The object the text holds (`{}` when it has none), or `null` when it cannot be understood. */
export function parseJsonc(text: string): JsonObject | null {
  const tokens = tokenize(text);
  if (!tokens) return null;
  if (!tokens.length) return {};
  const plain = tokens.filter((t, i) => !(t.text === ',' && /^[}\]]$/.test(tokens[i + 1]?.text ?? '')));
  try {
    const data: unknown = JSON.parse(plain.map((t) => t.text).join(' '));
    return isObject(data) ? data : null;
  } catch {
    return null;
  }
}

/** Where each property is. Only called on a text `parseJsonc` accepted. */
function tree(tokens: Token[]): Node {
  let i = 0;
  const value = (): Node => {
    const first = tokens[i++]!;
    if (first.text !== '{' && first.text !== '[') return { start: first.start, end: first.end };
    const close = first.text === '{' ? '}' : ']';
    const props: NonNullable<Node['props']> = [];
    let before: Token | undefined;
    while (tokens[i]!.text !== close) {
      const key = tokens[i]!;
      if (close === '}') i += 2;
      const child = value();
      const comma = tokens[i]!.text === ',' ? tokens[i++] : undefined;
      if (close === '}') props.push({ key: JSON.parse(key.text) as string, start: key.start, value: child, comma, before });
      before = comma;
    }
    const last = tokens[i++]!;
    return { start: first.start, end: last.end, ...(close === '}' ? { props } : {}) };
  };
  return value();
}

/** The property at `path`; with a repeated key, the last one, as `JSON.parse` reads it. */
function find(node: Node, path: string[]) {
  let prop: NonNullable<Node['props']>[number] | undefined;
  for (const key of path) {
    prop = (prop?.value ?? node).props?.filter((p) => p.key === key).at(-1);
    if (!prop) return undefined;
  }
  return prop;
}

const objectAt = (data: JsonObject, path: string[]): JsonObject | undefined =>
  path.reduce<JsonObject | undefined>((o, k) => (isObject(o?.[k]) ? (o[k] as JsonObject) : undefined), data);

const checked = (text: string, expected: JsonObject): string | null =>
  isDeepStrictEqual(parseJsonc(text), expected) ? text : null;

/** Cuts a range and, when that leaves its line empty, the line. */
function cut(text: string, start: number, end: number): string {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const rest = /^[ \t]*\r?\n/.exec(text.slice(end));
  if (rest && !text.slice(lineStart, start).trim()) return text.slice(0, lineStart) + text.slice(end + rest[0].length);
  return text.slice(0, start) + text.slice(end);
}

/** Text without the property, or `null` when it cannot be taken out safely. */
export function removeProperty(text: string, path: string[]): string | null {
  const data = parseJsonc(text);
  const tokens = tokenize(text);
  const prop = data && tokens?.length ? find(tree(tokens), path) : undefined;
  const parent = data && objectAt(data, path.slice(0, -1));
  if (!prop || !parent) return null;
  delete parent[path.at(-1)!];
  let out = cut(text, prop.start, prop.comma?.end ?? prop.value.end);
  // The last property: the comma that separated it from the previous one goes too.
  if (!prop.comma && prop.before) out = out.slice(0, prop.before.start) + out.slice(prop.before.end);
  return checked(out, data);
}

/** Text with one more property at the start of the object at `path`, or `null`. */
export function addProperty(text: string, path: string[], key: string, value: unknown): string | null {
  const data = parseJsonc(text);
  const tokens = tokenize(text);
  const prop = data && tokens?.length ? find(tree(tokens), path) : undefined;
  const target = data && objectAt(data, path);
  if (!prop?.value.props || !target || key in target) return null;
  target[key] = value;
  const at = prop.value.start + 1;
  const indent = /^\r?\n[ \t]*/.exec(text.slice(at))?.[0] ?? ' ';
  const comma = prop.value.props.length ? ',' : '';
  return checked(`${text.slice(0, at)}${indent}${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}${text.slice(at)}`, data);
}

/** Whether the object at `path` is `{}`, without even a comment inside. */
export function isBareEmpty(text: string, path: string[]): boolean {
  const tokens = parseJsonc(text) && tokenize(text);
  const prop = tokens?.length ? find(tree(tokens), path) : undefined;
  return !!prop && /^\{\s*\}$/.test(text.slice(prop.value.start, prop.value.end));
}
