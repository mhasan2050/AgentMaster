import { ImapFlow } from "imapflow";
import { clip, ConnectorError, integer, safeUrl, secret, text, type Args, type Connector, type Live } from "./common.js";

type Address = { name?: string; address?: string };
type Structure = { type?: string; part?: string; disposition?: string; childNodes?: Structure[] };
type Message = { uid: number; envelope?: { date?: Date | string; subject?: string; from?: Address[]; to?: Address[] }; bodyStructure?: Structure };
/** The subset of ImapFlow this connector relies on, so tests can substitute a fake server session. */
export type ImapClient = {
  on(event: "error", listener: (error: Error) => void): unknown;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  mailboxOpen(path: string, options: { readOnly: boolean }): Promise<{ exists: number }>;
  search(query: Record<string, unknown>, options: { uid: boolean }): Promise<number[] | false | undefined>;
  fetch(range: string, query: Record<string, unknown>, options?: { uid: boolean }): AsyncIterable<Message>;
  fetchOne(range: string, query: Record<string, unknown>, options?: { uid: boolean }): Promise<Message | false>;
  download(range: string, part: string | undefined, options: { uid: boolean; maxBytes: number }): Promise<{ content?: AsyncIterable<Uint8Array> | null }>;
};
export type ImapOptions = { host: string; port: number; secure: boolean; doSTARTTLS?: boolean; auth: { user: string; pass: string };
  logger: false; disableAutoIdle: boolean; connectionTimeout: number; greetingTimeout: number; socketTimeout: number; tls?: { ca: string } };

const BODY_BYTES = 65536;
const address = (list?: Address[]) => (list ?? []).slice(0, 10).map(item => String(item.address ?? "").slice(0, 254)).filter(Boolean);
const summary = (message: Message) => ({ uid: message.uid, subject: String(message.envelope?.subject ?? "").slice(0, 300),
  from: address(message.envelope?.from)[0] ?? "", date: message.envelope?.date ? new Date(message.envelope.date).toISOString() : "" });
function textPart(node: Structure | undefined, wanted: string): string | undefined {
  if (!node) return undefined;
  if (node.type === wanted && node.disposition !== "attachment") return node.part ?? "1";
  for (const child of node.childNodes ?? []) {
    const found = textPart(child, wanted);
    if (found) return found;
  }
  return undefined;
}
const stripHtml = (value: string) => value.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
  .replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

export function imapConnector(factory: (options: ImapOptions) => ImapClient = options => new ImapFlow(options) as unknown as ImapClient): Connector {
  async function session<T>(live: Live, work: (client: ImapClient, exists: number) => Promise<T>): Promise<T> {
    const host = String(live.config.host);
    await safeUrl(`https://${host}`, "IMAP server");
    const client = factory({ host, port: Number(live.config.port), secure: live.config.security === "tls",
      ...(live.config.security === "starttls" ? { doSTARTTLS: true } : {}),
      auth: { user: String(live.config.username), pass: live.secrets.password }, logger: false, disableAutoIdle: true,
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
      ...(live.config.caCertificate ? { tls: { ca: String(live.config.caCertificate) } } : {}) });
    // Without a listener a dropped connection would be raised as an uncaught exception.
    client.on("error", () => undefined);
    try { await client.connect(); }
    catch (error) {
      const rejected = (error as { authenticationFailed?: boolean } | undefined)?.authenticationFailed;
      client.close();
      throw new ConnectorError(rejected ? "The IMAP server rejected the user name or password"
        : "Could not connect securely to the IMAP server; check the host, port, security mode and certificate");
    }
    try {
      // Opening read-only (EXAMINE) means the server itself refuses flag changes and deletions.
      const mailbox = await client.mailboxOpen(String(live.config.mailbox), { readOnly: true });
      return await work(client, mailbox.exists);
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError("The IMAP server could not complete the request; check that the mailbox folder exists");
    } finally { await client.logout().catch(() => client.close()); }
  }
  return {
    type: "imap",
    fields: [
      { key: "host", label: "IMAP server host", required: true, placeholder: "imap.example.com" },
      { key: "port", label: "Port", required: true, placeholder: "993" },
      { key: "security", label: "Connection security", type: "select", required: true, options: [
        { value: "tls", label: "TLS (usually port 993)" }, { value: "starttls", label: "STARTTLS required (usually port 143)" }] },
      { key: "username", label: "User name", required: true, placeholder: "agent-inbox@example.com" },
      { key: "password", label: "Password or app password", type: "secret", required: true },
      { key: "mailbox", label: "Mailbox folder", required: true, placeholder: "INBOX" },
      { key: "caCertificate", label: "Private CA certificate (optional, PEM)", type: "textarea", help: "Only needed when the server's certificate is issued by your own certificate authority." }],
    notes: [
      "Use a dedicated mailbox account or an app password. The account's own permissions decide what can be read; this connection only opens the selected folder, read-only.",
      "Connections are always encrypted and the server certificate is verified. Agents can list, search and read messages but cannot send, move, flag or delete them."
    ],
    async validate(values, existing) {
      const port = Number(text(values, "port", "Port", { pattern: /^\d{1,5}$/ }));
      if (port < 1 || port > 65535) throw new ConnectorError("Port is invalid");
      const security = text(values, "security", "Connection security", { pattern: /^(tls|starttls)$/ });
      const host = text(values, "host", "IMAP server host", { max: 253, pattern: /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/ }).toLowerCase();
      const caCertificate = text(values, "caCertificate", "CA certificate", { max: 10000, optional: true });
      if (caCertificate && !/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(caCertificate)) throw new ConnectorError("CA certificate must be in PEM format");
      const username = text(values, "username", "User name", { max: 254 });
      const mailbox = text(values, "mailbox", "Mailbox folder", { max: 200 });
      const password = secret(values, "password", "Password", existing, { max: 1024 });
      await safeUrl(`https://${host}`, "IMAP server");
      return { config: { host, port, security, username, mailbox, ...(caCertificate ? { caCertificate } : {}) }, secrets: { password } };
    },
    tools() {
      return [{
        name: "list_recent_messages", approval: false,
        description: "List the most recent messages in the mailbox folder (uid, subject, sender, date).",
        parameters: { type: "object", additionalProperties: false, properties: { count: { type: "integer", minimum: 1, maximum: 10 } } },
        prepare: (args: Args) => ({ count: integer(args, "count", 1, 10, 5) }),
        run: (live, args) => session(live, async (client, exists) => {
          const list = [];
          if (exists > 0) {
            for await (const message of client.fetch(`${Math.max(1, exists - Number(args.count) + 1)}:*`, { uid: true, envelope: true })) list.push(summary(message));
          }
          return JSON.stringify(list.reverse());
        })
      }, {
        name: "search_messages", approval: false,
        description: "Search the mailbox folder for messages whose subject, sender or body contains the given text.",
        parameters: { type: "object", required: ["query"], additionalProperties: false, properties: { query: { type: "string" } } },
        prepare: (args: Args) => {
          if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 200 || /[\r\n\0]/.test(args.query)) throw new ConnectorError("query must be 1 to 200 characters on one line");
          return { query: args.query.trim() };
        },
        run: (live, args) => session(live, async client => {
          const found = await client.search({ or: [{ subject: args.query }, { from: args.query }, { body: args.query }] }, { uid: true });
          const uids = (found || []).slice(-10);
          const list = [];
          if (uids.length) for await (const message of client.fetch(uids.join(","), { uid: true, envelope: true }, { uid: true })) list.push(summary(message));
          return JSON.stringify(list.reverse());
        })
      }, {
        name: "read_message", approval: false,
        description: "Read the text of one message using a uid returned by list_recent_messages or search_messages.",
        parameters: { type: "object", required: ["uid"], additionalProperties: false, properties: { uid: { type: "integer" } } },
        prepare: (args: Args) => {
          if (args.uid === undefined || args.uid === null) throw new ConnectorError("uid is required");
          return { uid: integer(args, "uid", 1, 4294967295, 1) };
        },
        run: (live, args) => session(live, async client => {
          const message = await client.fetchOne(String(args.uid), { uid: true, envelope: true, bodyStructure: true }, { uid: true });
          if (!message) throw new ConnectorError("That message was not found");
          const plain = textPart(message.bodyStructure, "text/plain");
          const part = plain ?? textPart(message.bodyStructure, "text/html");
          let body = "";
          if (part) {
            const download = await client.download(String(args.uid), part, { uid: true, maxBytes: BODY_BYTES });
            const chunks: Uint8Array[] = [];
            let total = 0;
            for await (const chunk of download.content ?? []) {
              total += chunk.byteLength;
              if (total > BODY_BYTES) break;
              chunks.push(chunk);
            }
            body = Buffer.concat(chunks).toString("utf8");
            if (!plain) body = stripHtml(body);
          }
          return JSON.stringify({ ...summary(message), to: address(message.envelope?.to), body: clip(body || "(no readable text body)", 4500) });
        })
      }];
    },
    test: live => session(live, async (_client, exists) => `Connected. The folder contains ${exists} message(s).`)
  };
}
export const imap = imapConnector();
