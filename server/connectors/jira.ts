import { clip, ConnectorError, flag, parseJson, request, secret, text, type Args, type Connector, type Live, type Tool } from "./common.js";

const KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;
const PROJECT = /^[A-Z][A-Z0-9_]{1,19}$/;
const short = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";

async function jira(live: Live, path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const reply = await request(`https://${live.config.site}${path}`, "Jira", { ...init, headers: {
    authorization: `Basic ${Buffer.from(`${live.config.email}:${live.secrets.apiToken}`).toString("base64")}`,
    accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) } }, { maxBytes: 524288 });
  if (reply.status < 200 || reply.status >= 300) {
    throw new ConnectorError(`Jira returned HTTP ${reply.status}; check the API token, its permissions and the issue or project`);
  }
  return reply.body.length ? parseJson(reply, "Jira") : {};
}
const projects = (live: Live | { config: Live["config"] }) => live.config.projects as string[];
function allowed(config: Live["config"], project: unknown): string {
  if (typeof project !== "string" || !(config.projects as string[]).includes(project)) {
    throw new ConnectorError("That Jira project is not permitted for this connection");
  }
  return project;
}
function issueKey(config: Live["config"], args: Args): string {
  const key = text(args, "key", "key", { pattern: KEY });
  allowed(config, key.slice(0, key.lastIndexOf("-")));
  return key;
}
/** Jira Cloud stores rich text as Atlassian Document Format; agents only need its plain text. */
function plain(node: unknown, depth = 0): string {
  if (!node || typeof node !== "object" || depth > 30) return "";
  const value = node as { type?: unknown; text?: unknown; content?: unknown };
  const own = typeof value.text === "string" ? value.text : "";
  const children = Array.isArray(value.content) ? value.content.map(child => plain(child, depth + 1)).join("") : "";
  return own + children + (["paragraph", "heading", "listItem", "codeBlock"].includes(String(value.type)) ? "\n" : "");
}
const document = (value: string) => ({ type: "doc", version: 1,
  content: value.split(/\n{2,}/).filter(part => part.trim()).map(part => ({ type: "paragraph", content: [{ type: "text", text: part }] })) });
const escapeJql = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
function words(args: Args, key: string, label: string, max: number, optional = false): string {
  const value = args[key];
  if ((value === undefined || value === null || value === "") && optional) return "";
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new ConnectorError(`${label} must be 1 to ${max} characters`);
  return value.trim();
}
type Fields = { summary?: unknown; status?: { name?: unknown }; assignee?: { displayName?: unknown } | null; reporter?: { displayName?: unknown } | null;
  updated?: unknown; project?: { key?: unknown }; issuetype?: { name?: unknown }; description?: unknown;
  comment?: { comments?: { author?: { displayName?: unknown }; created?: unknown; body?: unknown }[] } };
const brief = (key: unknown, fields: Fields = {}) => ({ key: short(key, 40), summary: short(fields.summary, 300), status: short(fields.status?.name, 60),
  type: short(fields.issuetype?.name, 60), assignee: short(fields.assignee?.displayName, 120), updated: short(fields.updated, 40) });
async function issue(live: Live, key: string, fields: string): Promise<{ key: unknown; fields: Fields }> {
  const data = await jira(live, `/rest/api/3/issue/${key}?fields=${fields}`) as { key?: unknown; fields?: Fields };
  // An issue moved to another project still answers on its old key, so the project is checked on the result.
  allowed(live.config, data.fields?.project?.key);
  return { key: data.key, fields: data.fields ?? {} };
}

export const jiraConnector: Connector = {
  type: "jira",
  fields: [
    { key: "site", label: "Jira Cloud site", required: true, placeholder: "your-company.atlassian.net" },
    { key: "email", label: "Atlassian account email", required: true, placeholder: "agent-service@company.com" },
    { key: "apiToken", label: "API token", type: "secret", required: true },
    { key: "projects", label: "Permitted project keys", required: true, placeholder: "SUP, OPS", help: "Comma-separated. Agents cannot read or change issues in other projects through this connection." },
    { key: "allowComment", label: "Allow agents to request adding comments (each needs manager approval)", type: "checkbox" },
    { key: "allowCreate", label: "Allow agents to request creating issues (each needs manager approval)", type: "checkbox" }],
  notes: [
    "Use a dedicated Atlassian service account that only has access to the projects it needs. The API token carries all of that account's permissions; the project list here is an additional restriction enforced by this portal, not by Jira.",
    "Jira Cloud only. Jira Data Center is not supported."
  ],
  validate(values, existing) {
    const list = text(values, "projects", "Permitted project keys", { max: 500 }).split(",").map(part => part.trim().toUpperCase()).filter(Boolean);
    if (!list.length || list.length > 20 || !list.every(key => PROJECT.test(key))) throw new ConnectorError("Permitted project keys must be 1 to 20 Jira project keys separated by commas");
    const site = text(values, "site", "Jira Cloud site", { max: 120 }).replace(/^https:\/\//i, "").replace(/\/+$/, "").toLowerCase();
    // Credentials are only ever sent to Atlassian-hosted sites.
    if (!/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/.test(site)) throw new ConnectorError("Jira Cloud site must look like your-company.atlassian.net");
    return { config: {
      site,
      email: text(values, "email", "Atlassian account email", { max: 254, pattern: /^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/ }),
      projects: [...new Set(list)], allowComment: flag(values, "allowComment"), allowCreate: flag(values, "allowCreate")
    }, secrets: { apiToken: secret(values, "apiToken", "API token", existing, { max: 1024 }) } };
  },
  tools(config) {
    const tools: Tool[] = [{
      name: "search_issues", approval: false,
      description: `Search Jira issues in the permitted projects (${(config.projects as string[]).join(", ")}), most recently updated first.`,
      parameters: { type: "object", additionalProperties: false, properties: {
        text: { type: "string", description: "Keywords to find in issue text" }, status: { type: "string", description: "Exact status name, for example Open" } } },
      prepare: args => ({ text: words(args, "text", "text", 200, true), status: words(args, "status", "status", 60, true) }),
      run: async (live, args) => {
        // The query is assembled from escaped values; a model never supplies raw JQL.
        const jql = `project in (${projects(live).map(key => `"${key}"`).join(",")})` +
          (args.text ? ` AND text ~ "${escapeJql(String(args.text))}"` : "") +
          (args.status ? ` AND status = "${escapeJql(String(args.status))}"` : "") + " ORDER BY updated DESC";
        const data = await jira(live, "/rest/api/3/search/jql", { method: "POST",
          body: JSON.stringify({ jql, maxResults: 15, fields: ["summary", "status", "assignee", "updated", "project", "issuetype"] }) });
        if (!Array.isArray(data.issues)) throw new ConnectorError("Jira returned an invalid search result");
        return JSON.stringify((data.issues as { key?: unknown; fields?: Fields }[])
          .filter(entry => projects(live).includes(String(entry.fields?.project?.key))).map(entry => brief(entry.key, entry.fields)));
      }
    }, {
      name: "get_issue", approval: false,
      description: "Read one Jira issue, including its description and most recent comments.",
      parameters: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string", description: "Issue key such as SUP-12" } } },
      prepare: args => ({ key: issueKey(config, args) }),
      run: async (live, args) => {
        const found = await issue(live, String(args.key), "summary,status,assignee,reporter,description,updated,project,issuetype,comment");
        return JSON.stringify({ ...brief(found.key, found.fields), reporter: short(found.fields.reporter?.displayName, 120),
          description: clip(plain(found.fields.description).trim(), 3000),
          comments: (found.fields.comment?.comments ?? []).slice(-5).map(comment => ({ author: short(comment.author?.displayName, 120),
            created: short(comment.created, 40), text: clip(plain(comment.body).trim(), 400) })) });
      }
    }];
    if (config.allowComment) tools.push({
      name: "add_comment", approval: true,
      description: "Request adding a comment to a Jira issue. The comment is only added after the agent's manager approves it.",
      parameters: { type: "object", required: ["key", "comment"], additionalProperties: false, properties: { key: { type: "string" }, comment: { type: "string" } } },
      prepare: args => ({ key: issueKey(config, args), comment: words(args, "comment", "comment", 4000) }),
      run: async (live, args) => {
        await issue(live, String(args.key), "project");
        await jira(live, `/rest/api/3/issue/${args.key}/comment`, { method: "POST", body: JSON.stringify({ body: document(String(args.comment)) }) });
        return `Comment added to ${args.key}.`;
      }
    });
    if (config.allowCreate) tools.push({
      name: "create_issue", approval: true,
      description: "Request creating a Jira issue in a permitted project. The issue is only created after the agent's manager approves it.",
      parameters: { type: "object", required: ["projectKey", "summary", "description"], additionalProperties: false, properties: {
        projectKey: { type: "string" }, summary: { type: "string" }, description: { type: "string" }, issueType: { type: "string", description: "Defaults to Task" } } },
      prepare: args => ({ projectKey: allowed(config, typeof args.projectKey === "string" ? args.projectKey.toUpperCase() : args.projectKey),
        summary: words(args, "summary", "summary", 250), description: words(args, "description", "description", 4000),
        issueType: words(args, "issueType", "issueType", 60, true) || "Task" }),
      run: async (live, args) => {
        const data = await jira(live, "/rest/api/3/issue", { method: "POST", body: JSON.stringify({ fields: { project: { key: args.projectKey },
          summary: args.summary, description: document(String(args.description)), issuetype: { name: args.issueType } } }) });
        return `Created issue ${short(data.key, 40) || "(key not returned)"}.`;
      }
    });
    return tools;
  },
  async test(live) {
    const data = await jira(live, "/rest/api/3/myself");
    return `Connected to Jira as ${short(data.displayName, 120) || "the configured account"}.`;
  }
};
