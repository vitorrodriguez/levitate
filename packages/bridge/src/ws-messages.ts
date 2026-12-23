import { HEX_32_BYTES, isConversationId, isModelName, isSameProtocol, type ExtToDaemonMessage } from '@agy-chrome/shared';
import { z } from 'zod';
import { MAX_STOPPED } from './agent-sessions.js';

// `looseObject`: whatever extra the extension sends is preserved, only what the daemon uses is checked.
const id = z.string().min(1).max(200);
const optionalId = z.string().max(200).nullish();
// They come from the history, which can be imported from a file, and become arguments of the agent. Out of
// format they count as not sent: the conversation goes on, without the memory of the agent.
const agentConversation = optionalId.transform((value) => (isConversationId(value) ? value : undefined));
const agentModel = optionalId.transform((value) => (isModelName(value) ? value : undefined));

const tab = z.looseObject({
  tabId: z.number(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
  windowId: z.number(),
});

const toolResult = z.looseObject({
  ok: z.boolean(),
  summary: z.string(),
  error: z.string().nullish(),
  image: z.looseObject({ base64: z.string(), mimeType: z.string() }).nullish(),
  telemetry: z.looseObject({}).nullish(),
});

const groupStatus = z.looseObject({
  groupId: z.number().nullable(),
  groupTitle: z.string(),
  safetyMode: z.enum(['confirm_all', 'confirm_sensitive', 'group_auto']),
  activeTabId: z.number().nullable(),
  tabs: z.array(tab),
});

const helloMessage = z.looseObject({
  type: z.literal('auth:hello'),
  protocolVersion: z.string().max(20),
  clientNonce: z.string().regex(HEX_32_BYTES),
  extensionVersion: z.string().max(40).nullish(),
});

const proofMessage = z.looseObject({
  type: z.literal('auth:proof'),
  proof: z.string().regex(HEX_32_BYTES),
});

const sessionMessage = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('ping'), ts: z.number() }),
  z.looseObject({ type: z.literal('rpc:response'), requestId: id, result: toolResult }),
  z.looseObject({ type: z.literal('extension:status'), status: groupStatus }),
  z.looseObject({ type: z.literal('models:list'), requestId: id }),
  z.looseObject({
    type: z.literal('chat:send'),
    turnId: id,
    sessionId: optionalId,
    tabId: z.number().nullish(),
    prompt: z.string(),
    conversationId: agentConversation,
    model: agentModel,
    useSandbox: z.boolean().nullish(),
    activeTab: tab.nullish(),
    viewedTab: z.union([tab, z.literal('outside')]).nullish(),
  }),
  z.looseObject({
    type: z.literal('chat:resume'),
    turns: z.array(z.looseObject({ turnId: id, sessionId: id, seq: z.number() })).max(100),
  }),
  z.looseObject({
    type: z.literal('chat:cancel'),
    turnId: optionalId,
    sessionId: optionalId,
    reason: z.string().max(200).nullish(),
  }),
  z.looseObject({
    type: z.literal('chat:handoff'),
    requestId: id,
    title: z.string(),
    conversationId: agentConversation,
    activeTab: tab.nullish(),
    messages: z.array(
      z.looseObject({
        role: z.enum(['user', 'assistant', 'error']),
        text: z.string(),
        steps: z.array(z.string()).nullish(),
      })
    ),
  }),
  // Here, unlike the others, an extra field is refused: the server is the one that chooses address, version
  // and folder.
  z.strictObject({ type: z.literal('update:check'), reason: z.enum(['auto', 'about', 'asked']) }),
  z.strictObject({ type: z.literal('update:install') }),
  z.strictObject({ type: z.literal('update:cancel') }),
  z.strictObject({ type: z.literal('update:rollback') }),
  z.strictObject({ type: z.literal('agent:stop'), sessionId: id }),
  z.strictObject({ type: z.literal('agent:allow'), sessionId: id }),
  z.strictObject({ type: z.literal('agent:stopped'), sessionIds: z.array(id).max(MAX_STOPPED) }),
]);

export type HelloMessage = Extract<ExtToDaemonMessage, { type: 'auth:hello' }>;
export type SessionMessage = Exclude<ExtToDaemonMessage, { type: 'auth:hello' | 'auth:proof' }>;

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** `outdated`: it is the hello of an extension that speaks another protocol version. */
export function parseHello(raw: string): HelloMessage | 'outdated' | null {
  const json = parseJson(raw) as { type?: unknown; protocolVersion?: unknown } | null | undefined;
  if (json?.type === 'auth:hello' && !isSameProtocol(json.protocolVersion)) return 'outdated';
  const parsed = helloMessage.safeParse(json);
  return parsed.success ? (parsed.data as unknown as HelloMessage) : null;
}

export function parseProof(raw: string): string | null {
  const parsed = proofMessage.safeParse(parseJson(raw));
  return parsed.success ? parsed.data.proof : null;
}

/**
 * Message after authentication. Out of format, `message` comes back null; if it was a tool reply,
 * `requestId` says which call must be ended with an error instead of waiting for the deadline.
 */
export function parseSessionMessage(raw: string): {
  message: SessionMessage | null;
  requestId?: string;
} {
  const json = parseJson(raw);
  const parsed = sessionMessage.safeParse(json);
  if (parsed.success) return { message: parsed.data as unknown as SessionMessage };
  const requestId = (json as { requestId?: unknown } | null | undefined)?.requestId;
  return { message: null, ...(typeof requestId === 'string' ? { requestId } : {}) };
}
