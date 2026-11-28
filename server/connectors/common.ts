import { lookup } from "node:dns/promises";
import net from "node:net";

/** An error whose message is safe to show to administrators and to return to a model. */
export class ConnectorError extends Error {}

export type Field = {
  key: string; label: string; type?: "text" | "secret" | "checkbox" | "select" | "textarea";
  required?: boolean; placeholder?: string; help?: string; options?: { value: string; label: string }[];
};
export type Config = Record<string, unknown>;
export type Secrets = Record<string, string>;
export type Live = { config: Config; secrets: Secrets };
export type Args = Record<string, unknown>;
export type ToolDef = { name: string; description: string; parameters: Record<string, unknown>; approval: boolean };
export type Tool = ToolDef & {
  /** Validates and normalizes untrusted arguments without contacting the target system. */
  prepare(args: Args): Args;
  run(live: Live, args: Args): Promise<string>;
};
export type Connector = {
  type: string;
  fields: Field[];
  notes: string[];
  validate(values: Args, existing?: Live): Live | Promise<Live>;
  tools(config: Config): Tool[];
  test(live: Live): Promise<string>;
};

export const TOOL_RESULT_BYTES = 6000;
export const allowLocal = () => process.env.ALLOW_LOCAL_CONNECTORS === "true";

export function text(values: Args, key: string, label: string, options: { max?: number; pattern?: RegExp; optional?: boolean } = {}): string {
  const value = values[key];
  if (value === undefined || value === null || value === "") {
    if (options.optional) return "";
    throw new ConnectorError(`${label} is required`);
  }
  if (typeof value !== "string" || value.trim().length === 0 || value.length > (options.max ?? 200) ||
      (options.pattern && !options.pattern.test(value.trim()))) {
    throw new ConnectorError(`${label} is invalid`);
  }
  return value.trim();
}
/** A blank secret keeps the stored one, so secrets never have to be returned to the browser. */
export function secret(values: Args, key: string, label: string, existing?: Live, options: { max?: number; optional?: boolean } = {}): string {
  const value = values[key];
  if (value === undefined || value === null || value === "") {
    const stored = existing?.secrets[key];
    if (stored) return stored;
    if (options.optional) return "";
    throw new ConnectorError(`${label} is required`);
  }
  if (typeof value !== "string" || value.length > (options.max ?? 4096)) throw new ConnectorError(`${label} is invalid`);
  return value.trim();
}
export const flag = (values: Args, key: string) => values[key] === true;
export function integer(args: Args, key: string, min: number, max: number, fallback: number): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ConnectorError(`${key} must be a whole number from ${min} to ${max}`);
  }
  return value;
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
export function emails(args: Args, key: string): string[] {
  const value = args[key];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.length < 1 || list.length > 10 ||
      !list.every(item => typeof item === "string" && item.length <= 254 && EMAIL.test(item))) {
    throw new ConnectorError(`${key} must contain 1 to 10 valid email addresses`);
  }
  return list as string[];
}

export function clip(value: string, maxBytes = TOOL_RESULT_BYTES): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  // Decoding drops a multi-byte character split by the cut instead of emitting an invalid sequence.
  return `${new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, maxBytes - 40)).replace(/\uFFFD+$/, "")}\n[truncated]`;
}
export function asText(bytes: Uint8Array, truncated = false): string {
  if (bytes.subarray(0, 8000).includes(0)) throw new ConnectorError("This file appears to be binary. Only plain-text files can be read.");
  return clip(new TextDecoder("utf-8", { fatal: false }).decode(bytes)) + (truncated ? "\n[file truncated]" : "");
}
export const TEXT_FILE = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|ya?ml|log|ini|conf|rtf|eml|sql|py|js|ts|sh)$/i;
export function assertTextName(name: string) {
  if (!TEXT_FILE.test(name)) throw new ConnectorError("Only plain-text file types (for example .txt, .md, .csv, .json) can be read. Office and PDF documents are not supported yet.");
}

export type Reply = { status: number; headers: Headers; body: Buffer; truncated: boolean };
/**
 * Fixed-policy outbound request: no redirects, a hard timeout and a bounded body. Errors never include
 * the URL or headers, because they can carry credentials (for example SAS tokens).
 */
export async function request(url: string | URL | Request, label: string, init: RequestInit = {}, limits: { maxBytes?: number; truncate?: boolean } = {}): Promise<Reply> {
  const max = limits.maxBytes ?? 262144;
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20000) });
  } catch { throw new ConnectorError(`Could not reach ${label}`); }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total + value.byteLength > max) {
          if (!limits.truncate) throw new ConnectorError(`${label} returned a response that exceeds the size limit`);
          chunks.push(value.subarray(0, max - total));
          total = max; truncated = true;
          break;
        }
        total += value.byteLength;
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError(`Connection to ${label} was interrupted`);
    } finally { await reader.cancel().catch(() => undefined); }
  }
  return { status: response.status, headers: response.headers, body: Buffer.concat(chunks), truncated };
}
export function parseJson(reply: Reply, label: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(reply.body.toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* handled below */ }
  throw new ConnectorError(`${label} returned an invalid response`);
}

const blocked = new net.BlockList();
blocked.addSubnet("169.254.0.0", 16, "ipv4"); // link-local, including cloud metadata endpoints
blocked.addSubnet("0.0.0.0", 8, "ipv4");
blocked.addSubnet("224.0.0.0", 4, "ipv4");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");
blocked.addSubnet("fd00:ec2::", 32, "ipv6");
blocked.addAddress("::", "ipv6");
const loopback = new net.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function mapped(address: string, family: number): [string, "ipv4" | "ipv6"] {
  const match = family === 6 ? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address) : null;
  return match ? [match[1], "ipv4"] : [address, family === 6 ? "ipv6" : "ipv4"];
}
/**
 * Validates an administrator-supplied endpoint. HTTPS is required and link-local/metadata addresses are
 * always refused; plain HTTP and loopback are only accepted when ALLOW_LOCAL_CONNECTORS=true (development).
 * This reduces, but cannot fully prevent, server-side request forgery: DNS can change after the check.
 */
export async function safeUrl(value: unknown, label: string): Promise<URL> {
  let url: URL;
  try {
    if (typeof value !== "string" || value.length > 500) throw new Error();
    url = new URL(value.trim());
  } catch { throw new ConnectorError(`${label} must be a valid URL`); }
  if (url.username || url.password || url.hash) throw new ConnectorError(`${label} must not contain credentials or a fragment`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowLocal())) throw new ConnectorError(`${label} must use HTTPS`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: { address: string; family: number }[];
  try { addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host, { all: true }); }
  catch { throw new ConnectorError(`${label} host name could not be resolved`); }
  for (const entry of addresses) {
    const [address, family] = mapped(entry.address, entry.family);
    if (blocked.check(address, family) || (!allowLocal() && loopback.check(address, family))) {
      throw new ConnectorError(`${label} resolves to an address that is not allowed`);
    }
  }
  return url;
}
