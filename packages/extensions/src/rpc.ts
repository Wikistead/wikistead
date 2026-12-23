// JSON-RPC 2.0 between the host and an extension frame over a transferred MessagePort. Method
// names follow MCP Apps where the meaning matches (`ui/initialize`, `ui/open-link`, ...). Ours are
// `wks/*`.
//
// Frame messages are untrusted: the host only acts on what passes `parseFrameMessage`, and never
// inserts strings from a frame into its own DOM as markup.

export const JSONRPC = "2.0" as const;

export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** The host refuses: the extension lacks the grant, or the method is not offered here. */
  refused: -32001,
} as const;

/** Methods a frame may call or notify. Anything else is answered methodNotFound and otherwise ignored. */
export const FRAME_METHODS = [
  "ui/initialize",
  "ui/notifications/size-changed",
  "ui/open-link",
  "wks/data.call",
  "wks/source.get",
  "wks/source.replace",
  "wks/exit",
  "wks/import.result",
] as const;
export type FrameMethod = (typeof FRAME_METHODS)[number];

/** Default cap on one message from a frame. An importer's result has its own, larger cap. */
export const MAX_FRAME_MESSAGE_BYTES = 1_000_000;
/** No frame is taller than this. A bigger number is a bug or a hostile value. */
export const MAX_FRAME_HEIGHT = 20_000;
/** One macro's source, as the editor allows it. */
export const MAX_SOURCE_CHARS = 1_000_000;

export type RpcId = string | number;

export type FrameMessage =
  | { kind: "request"; id: RpcId; method: FrameMethod; params: Record<string, unknown> }
  | { kind: "notification"; method: FrameMethod; params: Record<string, unknown> }
  | { kind: "response"; id: RpcId; result?: unknown; error?: { code: number; message: string } }
  | { kind: "invalid"; id: RpcId | null; code: number; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is RpcId => (typeof v === "string" && v.length <= 64) || (typeof v === "number" && Number.isSafeInteger(v));

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

// Both runtimes have WHATWG URL; this package compiles without the DOM lib, so reach it untyped.
const URLCtor = (globalThis as unknown as { URL: new (s: string) => { protocol: string } }).URL;

/** Byte length of the JSON form, or -1 if the value is not plain JSON (functions, cycles, …). */
function jsonSize(v: unknown): number {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? -1 : utf8Length(s);
  } catch {
    return -1;
  }
}

/** Per-method parameter checks. Returns a reason when the params are refused. */
function checkParams(method: FrameMethod, p: Record<string, unknown>): string | null {
  switch (method) {
    case "ui/notifications/size-changed": {
      const h = p.height;
      if (typeof h !== "number" || !Number.isFinite(h) || h < 0 || h > MAX_FRAME_HEIGHT) return "height must be a number between 0 and 20000";
      if (p.width !== undefined && (typeof p.width !== "number" || !Number.isFinite(p.width) || p.width < 0)) return "width must be a non-negative number";
      return null;
    }
    case "ui/open-link": {
      if (typeof p.url !== "string" || p.url.length > 2048) return "url must be a string";
      let u: { protocol: string };
      try { u = new URLCtor(p.url); } catch { return "url is not a URL"; }
      return u.protocol === "https:" ? null : "only https links can be opened";
    }
    case "wks/source.replace":
      return typeof p.source === "string" && p.source.length <= MAX_SOURCE_CHARS ? null : "source must be a string within the size cap";
    case "wks/data.call":
      return typeof p.op === "string" && p.op.length <= 64 ? null : "op must be a string";
    default:
      return null;
  }
}

/**
 * Parse one message that arrived on the port. `maxBytes` bounds the JSON form of the whole message.
 * The caller passes a larger cap only for an importer frame.
 */
export function parseFrameMessage(data: unknown, maxBytes: number = MAX_FRAME_MESSAGE_BYTES): FrameMessage {
  const size = jsonSize(data);
  if (size < 0) return { kind: "invalid", id: null, code: RPC_ERRORS.parse, reason: "message is not plain JSON" };
  const id = isObj(data) && isId(data.id) ? data.id : null;
  if (size > maxBytes) return { kind: "invalid", id, code: RPC_ERRORS.invalidRequest, reason: "message is over the size cap" };
  if (!isObj(data) || data.jsonrpc !== JSONRPC) return { kind: "invalid", id, code: RPC_ERRORS.invalidRequest, reason: "not a JSON-RPC 2.0 message" };
  if (data.method === undefined) {
    // A response to a host request.
    if (id === null) return { kind: "invalid", id: null, code: RPC_ERRORS.invalidRequest, reason: "response without an id" };
    if (data.error !== undefined) {
      const e = data.error;
      if (!isObj(e) || typeof e.code !== "number" || typeof e.message !== "string") return { kind: "invalid", id, code: RPC_ERRORS.invalidRequest, reason: "malformed error" };
      return { kind: "response", id, error: { code: e.code, message: e.message.slice(0, 500) } };
    }
    return { kind: "response", id, result: data.result };
  }
  if (typeof data.method !== "string" || !(FRAME_METHODS as readonly string[]).includes(data.method)) {
    return { kind: "invalid", id, code: RPC_ERRORS.methodNotFound, reason: "unknown method" };
  }
  const method = data.method as FrameMethod;
  const params = data.params === undefined ? {} : data.params;
  if (!isObj(params)) return { kind: "invalid", id, code: RPC_ERRORS.invalidParams, reason: "params must be an object" };
  const bad = checkParams(method, params);
  if (bad) return { kind: "invalid", id, code: RPC_ERRORS.invalidParams, reason: bad };
  if (data.id === undefined) return { kind: "notification", method, params };
  if (id === null) return { kind: "invalid", id: null, code: RPC_ERRORS.invalidRequest, reason: "invalid id" };
  return { kind: "request", id, method, params };
}

export const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: JSONRPC, id, result });
export const rpcError = (id: RpcId | null, code: number, message: string) => ({ jsonrpc: JSONRPC, id, error: { code, message } });
export const rpcNotification = (method: string, params: Record<string, unknown>) => ({ jsonrpc: JSONRPC, method, params });
