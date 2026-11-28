import { asText, assertTextName, clip, ConnectorError, emails, flag, integer, parseJson, request, secret, text, UUID,
  type Args, type Connector, type Live, type Tool } from "./common.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
const READ_BYTES = 65536;

async function token(live: Live): Promise<string> {
  const reply = await request(`https://login.microsoftonline.com/${live.config.tenantId}/oauth2/v2.0/token`, "Microsoft identity service", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: String(live.config.clientId), client_secret: live.secrets.clientSecret,
      grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" })
  }, { maxBytes: 65536 });
  if (reply.status !== 200) throw new ConnectorError(`Microsoft identity service returned HTTP ${reply.status}; check the credentials and admin consent`);
  const data = parseJson(reply, "Microsoft identity service");
  if (typeof data.access_token !== "string" || !data.access_token) throw new ConnectorError("Microsoft identity service did not return an access token");
  return data.access_token;
}
async function graph(accessToken: string, path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const reply = await request(GRAPH + path, "Microsoft Graph", { ...init,
    headers: { authorization: `Bearer ${accessToken}`, ...(init.headers as Record<string, string> | undefined) } }, { maxBytes: 524288 });
  if (reply.status === 202 || reply.status === 204) return {};
  if (reply.status < 200 || reply.status >= 300) {
    let code = "";
    try {
      const value = (JSON.parse(reply.body.toString("utf8")) as { error?: { code?: unknown } }).error?.code;
      if (typeof value === "string" && /^[A-Za-z0-9_.]{1,60}$/.test(value)) code = ` (${value})`;
    } catch { /* the status code alone is reported */ }
    throw new ConnectorError(`Microsoft Graph returned HTTP ${reply.status}${code}; check the application's permissions and scope`);
  }
  return parseJson(reply, "Microsoft Graph");
}
function credentials(values: Args, existing?: Live) {
  return {
    tenantId: text(values, "tenantId", "Tenant ID", { pattern: UUID }).toLowerCase(),
    clientId: text(values, "clientId", "Application (client) ID", { pattern: UUID }).toLowerCase(),
    clientSecret: secret(values, "clientSecret", "Client secret", existing, { max: 2048 })
  };
}
const short = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";
const query = (values: Record<string, string>) => new URLSearchParams(values).toString();
function searchText(args: Args): string {
  const value = args.query;
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new ConnectorError("query must be 1 to 200 characters");
  return value.replace(/["\\]/g, " ").trim();
}
const credentialFields = [
  { key: "tenantId", label: "Microsoft tenant ID", required: true, placeholder: "Tenant UUID" },
  { key: "clientId", label: "Application (client) ID", required: true, placeholder: "Application UUID" },
  { key: "clientSecret", label: "Client secret", type: "secret" as const, required: true }
];

type Address = { emailAddress?: { address?: unknown } };
function summary(value: unknown) {
  const message = (value ?? {}) as { id?: unknown; subject?: unknown; bodyPreview?: unknown; receivedDateTime?: unknown; from?: Address };
  return { id: short(message.id, 600), subject: short(message.subject, 300), from: short(message.from?.emailAddress?.address, 254),
    received: short(message.receivedDateTime, 40), preview: short(message.bodyPreview, 300) };
}
function listOf(data: Record<string, unknown>): unknown[] {
  if (!Array.isArray(data.value)) throw new ConnectorError("Microsoft Graph returned an invalid list");
  return data.value;
}
function outgoing(args: Args): Args {
  const subject = args.subject, body = args.body;
  if (typeof subject !== "string" || !subject.trim() || subject.length > 300) throw new ConnectorError("subject must be 1 to 300 characters");
  if (typeof body !== "string" || !body.trim() || body.length > 8000) throw new ConnectorError("body must be 1 to 8,000 characters");
  return { to: emails(args, "to"), subject: subject.trim(), body };
}
const messageBody = (args: Args) => ({ subject: args.subject, body: { contentType: "Text", content: args.body },
  toRecipients: (args.to as string[]).map(address => ({ emailAddress: { address } })) });
const outgoingSchema = { type: "object", required: ["to", "subject", "body"], additionalProperties: false, properties: {
  to: { type: "array", items: { type: "string" }, description: "Recipient email addresses (1 to 10)" },
  subject: { type: "string" }, body: { type: "string", description: "Plain-text message body" } } };

export const microsoft365: Connector = {
  type: "microsoft365",
  fields: [...credentialFields,
    { key: "mailboxId", label: "Mailbox user object ID", required: true, placeholder: "Mailbox user UUID" },
    { key: "allowDraft", label: "Allow agents to create drafts in this mailbox", type: "checkbox" },
    { key: "allowSend", label: "Allow agents to request sending email (each message needs manager approval)", type: "checkbox" }],
  notes: [
    "Create a dedicated Entra application with application permissions Mail.Read (plus Mail.ReadWrite for drafts and Mail.Send for sending) and restrict it to this mailbox with Exchange Online Application RBAC or an application access policy.",
    "An unscoped Entra grant lets the application reach every mailbox regardless of the restriction configured here."
  ],
  validate(values, existing) {
    const { clientSecret, ...ids } = credentials(values, existing);
    return { config: { ...ids, mailboxId: text(values, "mailboxId", "Mailbox user object ID", { pattern: UUID }).toLowerCase(),
      allowDraft: flag(values, "allowDraft"), allowSend: flag(values, "allowSend") }, secrets: { clientSecret } };
  },
  tools(config) {
    const mailbox = `/users/${config.mailboxId}`;
    const select = "id,subject,bodyPreview,receivedDateTime,from";
    const tools: Tool[] = [{
      name: "list_recent_messages", approval: false,
      description: "List the most recent inbox messages (subject, sender, date, short preview).",
      parameters: { type: "object", additionalProperties: false, properties: { count: { type: "integer", minimum: 1, maximum: 10 } } },
      prepare: args => ({ count: integer(args, "count", 1, 10, 5) }),
      run: async (live, args) => JSON.stringify(listOf(await graph(await token(live),
        `${mailbox}/mailFolders/inbox/messages?${query({ $top: String(args.count), $select: select, $orderby: "receivedDateTime desc" })}`)).map(summary))
    }, {
      name: "search_messages", approval: false,
      description: "Search the mailbox for messages matching keywords.",
      parameters: { type: "object", required: ["query"], additionalProperties: false, properties: { query: { type: "string" } } },
      prepare: args => ({ query: searchText(args) }),
      run: async (live, args) => JSON.stringify(listOf(await graph(await token(live),
        `${mailbox}/messages?${query({ $search: `"${args.query}"`, $top: "10", $select: select })}`)).map(summary))
    }, {
      name: "read_message", approval: false,
      description: "Read the full text of one message using an id returned by list_recent_messages or search_messages.",
      parameters: { type: "object", required: ["messageId"], additionalProperties: false, properties: { messageId: { type: "string" } } },
      prepare: args => ({ messageId: text(args, "messageId", "messageId", { max: 600, pattern: /^[A-Za-z0-9_\-=]{10,600}$/ }) }),
      run: async (live, args) => {
        const data = await graph(await token(live), `${mailbox}/messages/${encodeURIComponent(String(args.messageId))}?${query({ $select: "subject,from,toRecipients,receivedDateTime,body" })}`,
          { headers: { prefer: 'outlook.body-content-type="text"' } }) as { subject?: unknown; receivedDateTime?: unknown; from?: Address; toRecipients?: Address[]; body?: { content?: unknown } };
        return JSON.stringify({ subject: short(data.subject, 300), from: short(data.from?.emailAddress?.address, 254),
          to: Array.isArray(data.toRecipients) ? data.toRecipients.slice(0, 10).map(item => short(item?.emailAddress?.address, 254)) : [],
          received: short(data.receivedDateTime, 40), body: clip(typeof data.body?.content === "string" ? data.body.content : "", 4500) });
      }
    }];
    if (config.allowDraft) tools.push({
      name: "create_draft", approval: false,
      description: "Save a draft email in the mailbox's Drafts folder. The draft is not sent.",
      parameters: outgoingSchema, prepare: outgoing,
      run: async (live, args) => {
        await graph(await token(live), `${mailbox}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(messageBody(args)) });
        return "Draft saved to the Drafts folder. It has not been sent.";
      }
    });
    if (config.allowSend) tools.push({
      name: "send_email", approval: true,
      description: "Request sending an email from the mailbox. The message is only sent after the agent's manager approves it.",
      parameters: outgoingSchema, prepare: outgoing,
      run: async (live, args) => {
        await graph(await token(live), `${mailbox}/sendMail`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: messageBody(args), saveToSentItems: true }) });
        return "Email accepted by Microsoft 365 for delivery.";
      }
    });
    return tools;
  },
  async test(live) {
    const data = await graph(await token(live), `/users/${live.config.mailboxId}/mailFolders/inbox?${query({ $select: "totalItemCount" })}`);
    return `Connected. The inbox contains ${Number(data.totalItemCount) || 0} message(s).`;
  }
};

async function site(accessToken: string, live: Live): Promise<string> {
  const data = await graph(accessToken, `/sites/${live.config.hostname}:${live.config.sitePath}?${query({ $select: "id" })}`);
  if (typeof data.id !== "string" || !/^[A-Za-z0-9.,-]{10,300}$/.test(data.id)) throw new ConnectorError("Microsoft Graph did not return a valid site");
  return data.id;
}
function folderPath(args: Args): string {
  const value = args.folder;
  if (value === undefined || value === null || value === "" || value === "/") return "";
  if (typeof value !== "string" || value.length > 400) throw new ConnectorError("folder is invalid");
  const segments = value.split("/").filter(Boolean);
  if (segments.some(part => part === "." || part === ".." || /[:*?"<>|\\]/.test(part))) throw new ConnectorError("folder is invalid");
  return segments.join("/");
}
function item(value: unknown) {
  const entry = (value ?? {}) as { id?: unknown; name?: unknown; size?: unknown; lastModifiedDateTime?: unknown; folder?: unknown; parentReference?: { path?: unknown } };
  const parent = short(entry.parentReference?.path, 500);
  return { id: short(entry.id, 200), name: short(entry.name, 300), type: entry.folder ? "folder" : "file",
    size: Number(entry.size) || 0, modified: short(entry.lastModifiedDateTime, 40), ...(parent ? { location: parent.replace(/^.*root:/, "") || "/" } : {}) };
}

export const sharepoint: Connector = {
  type: "sharepoint",
  fields: [...credentialFields,
    { key: "hostname", label: "SharePoint host name", required: true, placeholder: "contoso.sharepoint.com" },
    { key: "sitePath", label: "Site path", required: true, placeholder: "/sites/Finance" }],
  notes: [
    "Create a dedicated Entra application with the Sites.Selected application permission and grant it read access to this site only. A broader permission such as Sites.Read.All lets it reach every site regardless of the site configured here.",
    "Agents can list, search and read plain-text files in the site's default document library. Office and PDF documents cannot be read yet."
  ],
  validate(values, existing) {
    const { clientSecret, ...ids } = credentials(values, existing);
    return { config: { ...ids,
      hostname: text(values, "hostname", "SharePoint host name", { pattern: /^[a-z0-9][a-z0-9-]{0,62}\.sharepoint\.com$/i }).toLowerCase(),
      sitePath: text(values, "sitePath", "Site path", { pattern: /^\/(sites|teams)\/[A-Za-z0-9_.-]{1,100}$/ }) }, secrets: { clientSecret } };
  },
  tools() {
    const select = "id,name,size,lastModifiedDateTime,folder,file,parentReference";
    return [{
      name: "list_files", approval: false,
      description: "List files and folders in the SharePoint document library. Omit folder for the top level.",
      parameters: { type: "object", additionalProperties: false, properties: { folder: { type: "string", description: "Folder path such as Reports/2025" } } },
      prepare: args => ({ folder: folderPath(args) }),
      run: async (live, args) => {
        const accessToken = await token(live);
        const id = await site(accessToken, live);
        const folder = String(args.folder).split("/").filter(Boolean).map(encodeURIComponent).join("/");
        const data = await graph(accessToken, `/sites/${id}/drive/${folder ? `root:/${folder}:` : "root"}/children?${query({ $top: "50", $select: select })}`);
        return JSON.stringify(listOf(data).map(item));
      }
    }, {
      name: "search_files", approval: false,
      description: "Search the SharePoint document library by file name or content keywords.",
      parameters: { type: "object", required: ["query"], additionalProperties: false, properties: { query: { type: "string" } } },
      prepare: args => ({ query: searchText(args) }),
      run: async (live, args) => {
        const accessToken = await token(live);
        const id = await site(accessToken, live);
        const data = await graph(accessToken, `/sites/${id}/drive/root/search(q='${encodeURIComponent(String(args.query).replaceAll("'", "''"))}')?${query({ $top: "25", $select: select })}`);
        return JSON.stringify(listOf(data).map(item));
      }
    }, {
      name: "read_file", approval: false,
      description: "Read a plain-text file using an id returned by list_files or search_files.",
      parameters: { type: "object", required: ["itemId"], additionalProperties: false, properties: { itemId: { type: "string" } } },
      prepare: args => ({ itemId: text(args, "itemId", "itemId", { pattern: /^[A-Za-z0-9!_-]{5,200}$/ }) }),
      run: async (live, args) => {
        const accessToken = await token(live);
        const id = await site(accessToken, live);
        const data = await graph(accessToken, `/sites/${id}/drive/items/${args.itemId}`);
        if (data.folder || typeof data.name !== "string") throw new ConnectorError("That item is not a file");
        assertTextName(data.name);
        let download: URL;
        try { download = new URL(String(data["@microsoft.graph.downloadUrl"])); }
        catch { throw new ConnectorError("Microsoft Graph did not provide a download location for this file"); }
        // The download location is pre-authenticated, so the Graph bearer token must never be sent to it.
        if (download.protocol !== "https:" || !download.hostname.toLowerCase().endsWith(".sharepoint.com")) {
          throw new ConnectorError("Microsoft Graph returned an unexpected download location");
        }
        const reply = await request(download, "SharePoint", { headers: { range: `bytes=0-${READ_BYTES - 1}` } }, { maxBytes: READ_BYTES, truncate: true });
        if (reply.status !== 200 && reply.status !== 206) throw new ConnectorError(`SharePoint returned HTTP ${reply.status} while downloading the file`);
        return asText(reply.body, reply.truncated || Number(data.size) > reply.body.length);
      }
    }];
  },
  async test(live) {
    const accessToken = await token(live);
    const data = await graph(accessToken, `/sites/${await site(accessToken, live)}/drive?${query({ $select: "name" })}`);
    return `Connected to the "${short(data.name, 100) || "Documents"}" document library.`;
  }
};
