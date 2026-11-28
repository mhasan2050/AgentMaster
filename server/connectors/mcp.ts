import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { clip, ConnectorError, safeUrl, secret, text, type Args, type Config, type Connector, type Live, type Secrets, type Tool } from "./common.js";

export type Discovered = { name: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean };
export type ToolMode = "auto" | "approval";
const RESPONSE_BYTES = 2 * 1024 * 1024;
const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;
const RESERVED_HEADERS = ["host", "content-length", "content-type", "accept", "connection", "transfer-encoding", "mcp-session-id", "mcp-protocol-version", "cookie"];

/** Keeps every request on the configured origin and bounds how much a server can make this process buffer. */
function guardedFetch(origin: string) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    if (new URL(String(input)).origin !== origin) throw new Error("MCP request left the configured origin");
    const response = await fetch(input, { ...init, redirect: init?.redirect === "manual" ? "manual" : "error" });
    if (!response.body) return response;
    let total = 0;
    const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > RESPONSE_BYTES) controller.error(new Error("MCP response exceeded the size limit"));
        else controller.enqueue(chunk);
      }
    }));
    return new Response(limited, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
async function withClient<T>(live: Live, work: (client: Client) => Promise<T>): Promise<T> {
  const url = await safeUrl(live.config.url, "MCP server URL");
  const headers: Record<string, string> = live.secrets.authValue ? { [String(live.config.authHeader || "Authorization")]: live.secrets.authValue } : {};
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: "error" }, fetch: guardedFetch(url.origin),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } });
  const client = new Client({ name: "agentmaster", version: "0.1.0" }, { capabilities: {} });
  try {
    try { await client.connect(transport, { timeout: 15000 }); }
    catch (error) {
      const unauthorized = /unauthor|401|403/i.test(error instanceof Error ? error.message : "");
      throw new ConnectorError(unauthorized ? "The MCP server rejected the credentials. Servers that require interactive OAuth sign-in are not supported yet; use an API key or bearer token."
        : "Could not connect to the MCP server; check the URL and that it supports the Streamable HTTP transport");
    }
    return await work(client);
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    // Server-supplied error text is untrusted, so only a short excerpt is passed on.
    throw new ConnectorError(`The MCP server reported an error: ${clip(error instanceof Error ? error.message : "unknown error", 300)}`);
  } finally { await client.close().catch(() => undefined); }
}

export async function discoverTools(live: Live): Promise<{ tools: Discovered[]; skipped: number }> {
  return withClient(live, async client => {
    const result = await client.listTools(undefined, { timeout: 20000 });
    const tools: Discovered[] = [];
    let skipped = 0;
    for (const entry of result.tools.slice(0, 200)) {
      const schema = entry.inputSchema as Record<string, unknown> | undefined;
      if (!TOOL_NAME.test(entry.name) || !schema || schema.type !== "object" || Buffer.byteLength(JSON.stringify(schema)) > 4000 || tools.length >= 60 ||
          tools.some(tool => tool.name === entry.name)) { skipped++; continue; }
      tools.push({ name: entry.name, description: (entry.description ?? "").slice(0, 1000), inputSchema: schema, readOnly: entry.annotations?.readOnlyHint === true });
    }
    return { tools, skipped: skipped + Math.max(0, result.tools.length - 200) };
  });
}
/** Only tools from the last administrator-reviewed discovery can be enabled, each either automatic or approval-gated. */
export function toolModes(config: Config, requested: unknown): Record<string, ToolMode> {
  if (!requested || typeof requested !== "object" || Array.isArray(requested)) throw new ConnectorError("Provide the tools to enable");
  const known = new Set(discovered(config).map(tool => tool.name));
  const modes: Record<string, ToolMode> = {};
  for (const [name, mode] of Object.entries(requested)) {
    if (mode === "off") continue;
    if (!known.has(name) || (mode !== "auto" && mode !== "approval")) throw new ConnectorError("Unknown tool or mode; discover the server's tools again");
    modes[name] = mode;
  }
  return modes;
}
const discovered = (config: Config) => Array.isArray(config.discovered) ? config.discovered as Discovered[] : [];

export const mcp: Connector = {
  type: "mcp",
  fields: [
    { key: "url", label: "MCP server URL (Streamable HTTP)", required: true, placeholder: "https://mcp.example.com/mcp" },
    { key: "authHeader", label: "Credential header name", placeholder: "Authorization", help: "Leave blank for Authorization." },
    { key: "authValue", label: "Credential header value", type: "secret", placeholder: "Bearer your-api-token", help: "Sent to this server only. Leave blank if the server needs no credential." }],
  notes: [
    "Only connect MCP servers you trust: a server sees every argument an agent sends and its responses are fed to the model. Give the server's credential the least privilege the vendor allows.",
    "After saving, discover the server's tools and enable only the ones agents need. Each enabled tool either runs automatically or waits for manager approval. Tool definitions are pinned at discovery; re-discover to pick up changes.",
    "Remote servers using the Streamable HTTP transport with a static credential are supported. Interactive OAuth sign-in, the legacy SSE transport and local (stdio) servers are not supported yet."
  ],
  async validate(values, existing) {
    const url = (await safeUrl(text(values, "url", "MCP server URL", { max: 500 }), "MCP server URL")).href;
    const authHeader = text(values, "authHeader", "Credential header name", { max: 64, optional: true, pattern: /^[A-Za-z0-9-]{1,64}$/ }) || "Authorization";
    if (RESERVED_HEADERS.includes(authHeader.toLowerCase())) throw new ConnectorError("That header name cannot be used for credentials");
    const authValue = secret(values, "authValue", "Credential header value", existing, { max: 4096, optional: true });
    if (/[\r\n\0]/.test(authValue)) throw new ConnectorError("Credential header value is invalid");
    const category = ["crm", "accounting"].includes(String(values.category)) ? String(values.category) : "mcp";
    // Pointing the connection at a different server discards the reviewed tool list.
    const same = existing?.config.url === url;
    return { config: { url, authHeader, category: existing?.config.category ?? category,
      discovered: same ? discovered(existing!.config) : [], tools: same ? existing!.config.tools ?? {} : {} },
    secrets: (authValue ? { authValue } : {}) as Secrets };
  },
  tools(config) {
    const modes = (config.tools ?? {}) as Record<string, ToolMode>;
    return discovered(config).filter(tool => modes[tool.name]).map((tool): Tool => ({
      name: tool.name, approval: modes[tool.name] !== "auto",
      description: tool.description || `MCP tool ${tool.name}`,
      parameters: tool.inputSchema,
      prepare: (args: Args) => {
        if (Buffer.byteLength(JSON.stringify(args)) > 16000) throw new ConnectorError("Tool arguments are too large");
        return args;
      },
      run: (live, args) => withClient(live, async client => {
        const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: 30000 });
        const parts = Array.isArray(result.content) ? result.content as { type?: string; text?: unknown }[] : [];
        let output = parts.map(part => part.type === "text" && typeof part.text === "string" ? part.text : `[${String(part.type ?? "unknown")} content omitted]`).join("\n");
        if (!output && result.structuredContent) output = JSON.stringify(result.structuredContent);
        if (result.isError) throw new ConnectorError(`The MCP tool reported an error: ${clip(output || "no details", 500)}`);
        return clip(output || "(the tool returned no content)");
      })
    }));
  },
  test: live => withClient(live, async client => {
    const result = await client.listTools(undefined, { timeout: 20000 });
    return `Connected to ${clip(client.getServerVersion()?.name ?? "the MCP server", 100)}. It offers ${result.tools.length} tool(s).`;
  })
};
