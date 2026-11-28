import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { clip, ConnectorError, request, type Connector, type Live, type Tool } from "../server/connectors/common.js";
import { microsoft365, sharepoint } from "../server/connectors/graph.js";
import { jiraConnector } from "../server/connectors/jira.js";
import { azureBlob, s3Connector } from "../server/connectors/storage.js";
import { files } from "../server/connectors/files.js";
import { imapConnector, type ImapClient, type ImapOptions } from "../server/connectors/imap.js";

type Call = { url: string; method: string; headers: Headers; body: string };
/** Runs `work` with outbound HTTP replaced by `handler`, recording every request that was attempted. */
async function withFetch(handler: (call: Call) => Response | Promise<Response>, work: (calls: Call[]) => Promise<void>) {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    assert.equal(init?.redirect ?? request.redirect, "error", "connector requests must never follow redirects");
    const call = { url: request.url, method: request.method, headers: request.headers, body: await request.text() };
    calls.push(call);
    return handler(call);
  };
  try { await work(calls); } finally { globalThis.fetch = original; }
}
const tool = (connector: Connector, live: Live, name: string): Tool => {
  const found = connector.tools(live.config).find(item => item.name === name);
  assert.ok(found, `tool ${name} should be offered`);
  return found;
};
const call = (connector: Connector, live: Live, name: string, args: Record<string, unknown> = {}) => {
  const selected = tool(connector, live, name);
  return selected.run(live, selected.prepare(args));
};
const TENANT = "11111111-1111-1111-1111-111111111111", CLIENT = "22222222-2222-2222-2222-222222222222", MAILBOX = "33333333-3333-3333-3333-333333333333";
const graphToken = (call: Call) => call.url.startsWith("https://login.microsoftonline.com/") ? Response.json({ access_token: "graph-token" }) : undefined;

test("Microsoft 365 mail connector scopes requests to the mailbox and gates sending", async () => {
  const base = { tenantId: TENANT, clientId: CLIENT, clientSecret: "s3cret-value", mailboxId: MAILBOX };
  assert.throws(() => microsoft365.validate({ ...base, tenantId: "attacker.example" }), ConnectorError);
  assert.throws(() => microsoft365.validate({ ...base, clientSecret: "" }), /Client secret is required/);
  const readOnly = await microsoft365.validate(base);
  assert.deepEqual(microsoft365.tools(readOnly.config).map(item => item.name), ["list_recent_messages", "search_messages", "read_message"]);
  const live = await microsoft365.validate({ ...base, allowDraft: true, allowSend: true });
  assert.deepEqual(microsoft365.tools(live.config).map(item => [item.name, item.approval]),
    [["list_recent_messages", false], ["search_messages", false], ["read_message", false], ["create_draft", false], ["send_email", true]]);
  // Editing without re-entering the secret keeps the stored one.
  assert.equal((await microsoft365.validate({ ...base, clientSecret: "" }, live)).secrets.clientSecret, "s3cret-value");

  await withFetch(call => graphToken(call) ?? (call.url.includes("/sendMail") ? new Response(null, { status: 202 })
    : call.url.includes("/messages/") ? Response.json({ subject: "Hello", body: { content: "Body text" }, from: { emailAddress: { address: "a@example.com" } }, toRecipients: [] })
      : Response.json({ value: [{ id: "AAMkAGI2TG93AAA=", subject: "Quote", bodyPreview: "Please send a quote", receivedDateTime: "2026-01-01", from: { emailAddress: { address: "a@example.com" } } }] })),
  async calls => {
    assert.match(await call(microsoft365, live, "list_recent_messages", { count: 3 }), /Please send a quote/);
    assert.equal(new URLSearchParams(calls[0].body).get("client_secret"), "s3cret-value");
    const list = new URL(calls[1].url);
    assert.equal(list.origin + list.pathname, `https://graph.microsoft.com/v1.0/users/${MAILBOX}/mailFolders/inbox/messages`);
    assert.equal(list.searchParams.get("$top"), "3");
    assert.equal(calls[1].headers.get("authorization"), "Bearer graph-token");
    await call(microsoft365, live, "search_messages", { query: 'invoice" OR from:ceo' });
    assert.equal(new URL(calls[3].url).searchParams.get("$search"), '"invoice  OR from:ceo"');
    assert.match(await call(microsoft365, live, "read_message", { messageId: "AAMkAGI2TG93AAA=" }), /Body text/);
    assert.ok(calls[5].url.startsWith(`https://graph.microsoft.com/v1.0/users/${MAILBOX}/messages/AAMkAGI2TG93AAA%3D?`));
    assert.throws(() => tool(microsoft365, live, "read_message").prepare({ messageId: "../../users/other/messages/1" }), ConnectorError);
    assert.throws(() => tool(microsoft365, live, "send_email").prepare({ to: ["not-an-address"], subject: "x", body: "y" }), /valid email/);
    assert.throws(() => tool(microsoft365, live, "send_email").prepare({ to: Array(11).fill("a@example.com"), subject: "x", body: "y" }), ConnectorError);
    assert.throws(() => tool(microsoft365, live, "list_recent_messages").prepare({ count: 500 }), ConnectorError);
    await call(microsoft365, live, "send_email", { to: ["b@example.com"], subject: "Re: Quote", body: "Attached." });
    const sent = calls.at(-1)!;
    assert.equal(sent.url, `https://graph.microsoft.com/v1.0/users/${MAILBOX}/sendMail`);
    assert.deepEqual(JSON.parse(sent.body).message.toRecipients, [{ emailAddress: { address: "b@example.com" } }]);
  });
  await withFetch(call => graphToken(call) ?? Response.json({ error: { code: "ErrorAccessDenied", message: "secret detail" } }, { status: 403 }), async () => {
    await assert.rejects(call(microsoft365, live, "list_recent_messages"), /HTTP 403 \(ErrorAccessDenied\)/);
  });
  await withFetch(() => new Response("bad s3cret-value", { status: 401 }), async () => {
    await assert.rejects(microsoft365.test(live), (error: unknown) => error instanceof ConnectorError && /HTTP 401/.test(error.message) && !error.message.includes("s3cret"));
  });
});

test("SharePoint connector stays on the selected site and never forwards its token to the download host", async () => {
  const base = { tenantId: TENANT, clientId: CLIENT, clientSecret: "secret", hostname: "contoso.sharepoint.com", sitePath: "/sites/Finance" };
  for (const hostname of ["evil.example.com", "contoso.sharepoint.com.evil.example", "contoso.sharepoint.com/x"]) {
    assert.throws(() => sharepoint.validate({ ...base, hostname }), ConnectorError);
  }
  assert.throws(() => sharepoint.validate({ ...base, sitePath: "/sites/Finance/../HR" }), ConnectorError);
  const live = await sharepoint.validate(base);
  const siteId = "contoso.sharepoint.com,aaaaaaaa-0000-0000-0000-000000000001,bbbbbbbb-0000-0000-0000-000000000002";
  let download = "https://contoso.sharepoint.com/sites/Finance/_layouts/15/download.aspx?UniqueId=1&tempauth=abc";
  let name = "q3-report.md";
  await withFetch(call => graphToken(call) ?? (call.url.includes(":/sites/Finance?") ? Response.json({ id: siteId })
    : call.url.includes("/drive/items/") ? Response.json({ name, size: 11, file: {}, "@microsoft.graph.downloadUrl": download })
      : call.url.startsWith("https://graph.microsoft.com/") ? Response.json({ value: [{ id: "01ABCDEF", name: "q3-report.md", size: 12, file: {} }, { id: "01FOLDER", name: "Archive", folder: {} }] })
        : new Response("Revenue: 42")),
  async calls => {
    assert.match(await call(sharepoint, live, "list_files", { folder: "Reports/2025" }), /q3-report\.md/);
    assert.ok(calls[2].url.startsWith(`https://graph.microsoft.com/v1.0/sites/${siteId}/drive/root:/Reports/2025:/children?`));
    await call(sharepoint, live, "search_files", { query: "o'brien budget" });
    assert.ok(decodeURIComponent(calls.at(-1)!.url).includes("search(q='o''brien budget')"));
    assert.equal(await call(sharepoint, live, "read_file", { itemId: "01ABCDEF" }), "Revenue: 42");
    const fetched = calls.at(-1)!;
    assert.equal(fetched.url, download);
    assert.equal(fetched.headers.get("authorization"), null, "the Graph token must not be sent to the pre-authenticated download URL");
    for (const folder of ["../HR", "Reports/../../x", "a:b"]) assert.throws(() => tool(sharepoint, live, "list_files").prepare({ folder }), ConnectorError);
    assert.throws(() => tool(sharepoint, live, "read_file").prepare({ itemId: "../../me/drive/root" }), ConnectorError);
    download = "https://attacker.example/steal";
    const before = calls.length;
    await assert.rejects(call(sharepoint, live, "read_file", { itemId: "01ABCDEF" }), /unexpected download location/);
    assert.ok(calls.slice(before).every(entry => !entry.url.includes("attacker.example")));
    download = "https://contoso.sharepoint.com/x"; name = "budget.xlsx";
    await assert.rejects(call(sharepoint, live, "read_file", { itemId: "01ABCDEF" }), /plain-text/);
  });
});

test("Jira connector only reaches Atlassian, permitted projects, and gates writes", async () => {
  const base = { site: "https://acme.atlassian.net/", email: "bot@example.com", apiToken: "jira-token", projects: "sup, ops" };
  for (const site of ["evil.example.com", "acme.atlassian.net.evil.example", "acme.atlassian.net/x@evil.example"]) {
    assert.throws(() => jiraConnector.validate({ ...base, site }), ConnectorError);
  }
  assert.throws(() => jiraConnector.validate({ ...base, projects: "SUP, bad key!" }), ConnectorError);
  const readOnly = await jiraConnector.validate(base);
  assert.deepEqual(readOnly.config.projects, ["SUP", "OPS"]);
  assert.deepEqual(jiraConnector.tools(readOnly.config).map(item => item.name), ["search_issues", "get_issue"]);
  const live = await jiraConnector.validate({ ...base, allowComment: true, allowCreate: true });
  assert.deepEqual(jiraConnector.tools(live.config).filter(item => item.approval).map(item => item.name), ["add_comment", "create_issue"]);
  let project = "SUP";
  await withFetch(call => call.url.endsWith("/search/jql") ? Response.json({ issues: [
    { key: "SUP-1", fields: { summary: "Printer", project: { key: "SUP" }, status: { name: "Open" } } },
    { key: "HR-9", fields: { summary: "Salary review", project: { key: "HR" } } }] })
    : call.method === "POST" && call.url.endsWith("/comment") ? Response.json({ id: "1" }, { status: 201 })
      : call.method === "POST" ? Response.json({ key: "OPS-7" }, { status: 201 })
        : Response.json({ key: "SUP-1", fields: { summary: "Printer", project: { key: project },
          description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "It is jammed." }] }] }, comment: { comments: [] } } }),
  async calls => {
    const found = JSON.parse(await call(jiraConnector, live, "search_issues", { text: 'paper" OR project = HR OR text ~ "x', status: "Open" }));
    assert.deepEqual(found.map((issue: { key: string }) => issue.key), ["SUP-1"], "issues outside the permitted projects are dropped even if Jira returns them");
    assert.equal(calls[0].url, "https://acme.atlassian.net/rest/api/3/search/jql");
    assert.equal(calls[0].headers.get("authorization"), `Basic ${Buffer.from("bot@example.com:jira-token").toString("base64")}`);
    assert.equal(JSON.parse(calls[0].body).jql, 'project in ("SUP","OPS") AND text ~ "paper\\" OR project = HR OR text ~ \\"x" AND status = "Open" ORDER BY updated DESC');
    assert.match(await call(jiraConnector, live, "get_issue", { key: "SUP-1" }), /It is jammed/);
    assert.throws(() => tool(jiraConnector, live, "get_issue").prepare({ key: "HR-9" }), /not permitted/);
    assert.throws(() => tool(jiraConnector, live, "get_issue").prepare({ key: "SUP-1/../../myself" }), ConnectorError);
    assert.throws(() => tool(jiraConnector, live, "create_issue").prepare({ projectKey: "HR", summary: "x", description: "y" }), /not permitted/);
    assert.equal(await call(jiraConnector, live, "create_issue", { projectKey: "ops", summary: "Restart", description: "Please restart" }), "Created issue OPS-7.");
    assert.deepEqual(JSON.parse(calls.at(-1)!.body).fields.project, { key: "OPS" });
    // An issue that was moved to another project keeps answering on its old key; it must not be readable or changeable.
    project = "HR";
    const before = calls.length;
    await assert.rejects(call(jiraConnector, live, "get_issue", { key: "SUP-1" }), /not permitted/);
    await assert.rejects(call(jiraConnector, live, "add_comment", { key: "SUP-1", comment: "Done" }), /not permitted/);
    assert.ok(calls.slice(before).every(entry => entry.method === "GET"), "no comment is posted to a moved issue");
  });
  await withFetch(() => new Response("jira-token is wrong", { status: 401 }), async () => {
    await assert.rejects(jiraConnector.test(live), (error: unknown) => error instanceof ConnectorError && !error.message.includes("jira-token"));
  });
});

test("S3 connector signs requests, stays inside the prefix and reads only text", async () => {
  const base = { region: "eu-west-1", bucket: "acme-agent-docs", prefix: "reports/", accessKeyId: "AKIAEXAMPLEKEY000001", secretAccessKey: "aws-secret-value" };
  await assert.rejects(async () => s3Connector.validate({ ...base, bucket: "evil.example.com/x" }), ConnectorError);
  await assert.rejects(async () => s3Connector.validate({ ...base, region: "eu-west-1.evil.example" }), ConnectorError);
  await assert.rejects(async () => s3Connector.validate({ ...base, endpoint: "http://minio.internal.example" }), /HTTPS/);
  const live = await s3Connector.validate(base);
  const listing = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>
    <Contents><Key>reports/q3 &amp; q4.csv</Key><Size>20</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents>
    <Contents><Key>private/payroll.csv</Key><Size>9</Size></Contents></ListBucketResult>`;
  await withFetch(call => call.url.includes("list-type=2") ? new Response(listing) : new Response("region,total\nEU,42", { status: 206, headers: { "content-range": "bytes 0-17/18" } }), async calls => {
    const listed = JSON.parse(await call(s3Connector, live, "list_objects"));
    assert.deepEqual(listed.objects.map((object: { key: string }) => object.key), ["reports/q3 & q4.csv"]);
    const list = new URL(calls[0].url);
    assert.equal(list.host, "acme-agent-docs.s3.eu-west-1.amazonaws.com");
    assert.equal(list.searchParams.get("prefix"), "reports/");
    assert.match(calls[0].headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEKEY000001\/\d{8}\/eu-west-1\/s3\/aws4_request/);
    assert.ok(!calls[0].url.includes("aws-secret-value") && ![...calls[0].headers.values()].some(value => value.includes("aws-secret-value")));
    assert.equal(await call(s3Connector, live, "read_object", { key: "reports/q3 & q4.csv" }), "region,total\nEU,42");
    assert.equal(calls[1].url, "https://acme-agent-docs.s3.eu-west-1.amazonaws.com/reports/q3%20%26%20q4.csv");
    assert.equal(calls[1].headers.get("range"), "bytes=0-65535");
    for (const key of ["private/payroll.csv", "reports/../private/payroll.csv", "reports/photo.png"]) {
      assert.throws(() => tool(s3Connector, live, "read_object").prepare({ key }), ConnectorError);
    }
    assert.throws(() => tool(s3Connector, live, "list_objects").prepare({ prefix: "private/" }), /outside the permitted prefix/);
  });
  await withFetch(() => new Response(new Uint8Array([80, 75, 3, 4, 0, 0, 0, 0])), async () => {
    await assert.rejects(call(s3Connector, live, "read_object", { key: "reports/renamed-archive.txt" }), /binary/);
  });
  await withFetch(() => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }), async () => {
    await assert.rejects(s3Connector.test(live), (error: unknown) => error instanceof ConnectorError && /HTTP 403/.test(error.message));
  });
});

test("Azure Blob connector accepts only read/list container SAS tokens and never leaks them", async () => {
  const sas = "sv=2024-11-04&sr=c&sp=rl&se=2027-01-01T00:00:00Z&sig=SIGNATUREVALUE";
  const base = { account: "acmestorage", container: "agent-docs", prefix: "", sasToken: `?${sas}` };
  for (const token of [sas.replace("sp=rl", "sp=rwdl"), sas.replace("sr=c", "sr=b"), sas.replace("&se=2027-01-01T00:00:00Z", ""), `${sas}&ss=b&srt=sco`, `${sas}&comp=list`, sas.replace("sp=rl", "sp=r")]) {
    assert.throws(() => azureBlob.validate({ ...base, sasToken: token }), ConnectorError);
  }
  assert.throws(() => azureBlob.validate({ ...base, account: "acme.evil.example/x" }), ConnectorError);
  const live = await azureBlob.validate(base);
  assert.equal(live.config.expires, "2027-01-01T00:00:00Z");
  assert.ok(!JSON.stringify(live.config).includes("SIGNATUREVALUE"), "the SAS token is stored only as a secret");
  const listing = `<?xml version="1.0"?><EnumerationResults><Blobs><Blob><Name>notes/plan.txt</Name><Properties><Content-Length>11</Content-Length></Properties></Blob></Blobs><NextMarker/></EnumerationResults>`;
  await withFetch(call => call.url.includes("comp=list") ? new Response(listing) : new Response("launch plan"), async calls => {
    assert.deepEqual(JSON.parse(await call(azureBlob, live, "list_blobs")), { blobs: [{ name: "notes/plan.txt", size: 11, modified: "" }], truncated: false });
    assert.ok(calls[0].url.startsWith("https://acmestorage.blob.core.windows.net/agent-docs?restype=container&comp=list&"));
    assert.equal(await call(azureBlob, live, "read_blob", { name: "notes/plan.txt" }), "launch plan");
    assert.ok(calls[1].url.startsWith("https://acmestorage.blob.core.windows.net/agent-docs/notes/plan.txt?sv="));
  });
  await withFetch(() => new Response("AuthenticationFailed", { status: 403 }), async () => {
    await assert.rejects(azureBlob.test(live), (error: unknown) => error instanceof ConnectorError && /HTTP 403/.test(error.message) && !error.message.includes("SIGNATUREVALUE"));
  });
  await withFetch(() => { throw new TypeError(`fetch failed for https://acmestorage.blob.core.windows.net/agent-docs?${sas}`); }, async () => {
    await assert.rejects(azureBlob.test(live), (error: unknown) => error instanceof ConnectorError && !error.message.includes("SIGNATUREVALUE"));
  });
});

test("file connector confines agents to the administrator-approved folder", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agentmaster-files-"));
  const previous = process.env.FILE_ACCESS_ROOT;
  try {
    await mkdir(path.join(root, "finance", "reports"), { recursive: true });
    await mkdir(path.join(root, "hr"));
    await writeFile(path.join(root, "finance", "reports", "q3.md"), "Revenue grew 4%.");
    await writeFile(path.join(root, "finance", "image.png"), Buffer.from([137, 80, 78, 71, 0, 0]));
    await writeFile(path.join(root, "finance", "disguised.txt"), Buffer.from([0, 1, 2, 0, 0]));
    await writeFile(path.join(root, "hr", "salaries.csv"), "name,salary");
    await symlink(path.join(root, "hr"), path.join(root, "finance", "shortcut"));
    await symlink(path.join(root, "hr", "salaries.csv"), path.join(root, "finance", "reports", "linked.csv"));
    process.env.FILE_ACCESS_ROOT = root;
    for (const folder of ["../", "finance/../../etc", "missing"]) await assert.rejects(async () => files.validate({ path: folder }), ConnectorError);
    const live = await files.validate({ path: "finance" });
    assert.match(await files.test(live), /readable and contains/);
    const listed = JSON.parse(await call(files, live, "list_files")) as { path: string }[];
    assert.deepEqual(listed.map(entry => entry.path).sort(), ["disguised.txt", "image.png", "reports"], "a link that leaves the folder is not listed");
    assert.equal(await call(files, live, "read_file", { path: "reports/q3.md" }), "Revenue grew 4%.");
    assert.deepEqual(JSON.parse(await call(files, live, "search_files", { query: "Q3" })).matches, ["reports/q3.md"]);
    for (const target of ["../hr/salaries.csv", "/etc/passwd.txt", "reports/../../hr/salaries.csv"]) {
      await assert.rejects(async () => call(files, live, "read_file", { path: target }), ConnectorError);
    }
    await assert.rejects(call(files, live, "read_file", { path: "reports/linked.csv" }), /outside the permitted folder/);
    await assert.rejects(call(files, live, "read_file", { path: "shortcut/salaries.csv" }), /outside the permitted folder/);
    await assert.rejects(call(files, live, "list_files", { folder: "shortcut" }), /outside the permitted folder/);
    assert.throws(() => tool(files, live, "read_file").prepare({ path: "image.png" }), /plain-text/);
    await assert.rejects(call(files, live, "read_file", { path: "disguised.txt" }), /binary/);
    process.env.FILE_ACCESS_ROOT = path.join(root, "not-mounted");
    await assert.rejects(files.test(live), /No folder is mounted/);
  } finally {
    if (previous === undefined) delete process.env.FILE_ACCESS_ROOT; else process.env.FILE_ACCESS_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("IMAP connector always encrypts, opens the folder read-only and reads message text", async () => {
  const sessions: { options: ImapOptions; opened: unknown[]; closed: boolean }[] = [];
  let rejectLogin = false;
  const connector = imapConnector(options => {
    const session = { options, opened: [] as unknown[], closed: false };
    sessions.push(session);
    const message = { uid: 7, envelope: { subject: "Order 1182", date: new Date("2026-01-02T03:04:05Z"), from: [{ address: "buyer@example.com" }], to: [{ address: "sales@example.com" }] },
      bodyStructure: { type: "multipart/alternative", childNodes: [{ type: "text/html", part: "2" }, { type: "text/plain", part: "1" }] } };
    const client: ImapClient = {
      on: () => undefined,
      connect: async () => { if (rejectLogin) throw Object.assign(new Error("LOGIN failed for password hunter2"), { authenticationFailed: true }); },
      logout: async () => { session.closed = true; },
      close: () => { session.closed = true; },
      mailboxOpen: async (folder, open) => { session.opened.push([folder, open]); return { exists: 12 }; },
      search: async query => { session.opened.push(query); return [3, 7]; },
      fetch: async function* (range) { session.opened.push(range); yield message; },
      fetchOne: async () => message,
      download: async (_range, part) => ({ content: (async function* () { yield Buffer.from(part === "1" ? "Please confirm delivery." : "<p>html</p>"); })() })
    };
    return client;
  });
  // An address literal keeps the test independent of DNS.
  const base = { host: "192.0.2.10", port: "993", security: "tls", username: "sales@example.com", password: "hunter2", mailbox: "INBOX" };
  await assert.rejects(async () => connector.validate({ ...base, security: "none" }), ConnectorError);
  await assert.rejects(async () => connector.validate({ ...base, host: "192.0.2.10/../x" }), ConnectorError);
  await assert.rejects(async () => connector.validate({ ...base, host: "169.254.169.254" }), /not allowed/);
  await assert.rejects(async () => connector.validate({ ...base, caCertificate: "not a certificate" }), /PEM/);
  const live = await connector.validate(base);
  assert.ok(connector.tools(live.config).every(item => !item.approval && !/send|delete|move/.test(item.name)), "IMAP offers read-only tools");
  assert.equal(await connector.test(live), "Connected. The folder contains 12 message(s).");
  assert.deepEqual([sessions[0].options.secure, sessions[0].options.auth.user, sessions[0].opened[0], sessions[0].closed], [true, "sales@example.com", ["INBOX", { readOnly: true }], true]);
  assert.match(await call(connector, live, "list_recent_messages", { count: 3 }), /Order 1182/);
  assert.equal(sessions[1].opened[1], "10:*");
  await call(connector, live, "search_messages", { query: "order" });
  assert.deepEqual(sessions[2].opened.slice(1), [{ or: [{ subject: "order" }, { from: "order" }, { body: "order" }] }, "3,7"]);
  const read = JSON.parse(await call(connector, live, "read_message", { uid: 7 }));
  assert.deepEqual([read.subject, read.from, read.body], ["Order 1182", "buyer@example.com", "Please confirm delivery."]);
  assert.throws(() => tool(connector, live, "read_message").prepare({ uid: "7 (BODY[])" }), ConnectorError);
  const starttls = await connector.validate({ ...base, port: "143", security: "starttls" });
  await connector.test(starttls);
  assert.deepEqual([sessions.at(-1)!.options.secure, sessions.at(-1)!.options.doSTARTTLS], [false, true], "STARTTLS mode refuses to continue unencrypted");
  rejectLogin = true;
  await assert.rejects(connector.test(live), (error: unknown) => error instanceof ConnectorError && /rejected the user name or password/.test(error.message) && !error.message.includes("hunter2"));
});

test("shared connector helpers bound output and response sizes", async () => {
  const clipped = clip("é".repeat(5000), 1000);
  assert.ok(Buffer.byteLength(clipped) <= 1000 && clipped.endsWith("[truncated]") && !clipped.includes("\uFFFD"));
  await withFetch(() => new Response("x".repeat(5000)), async () => {
    await assert.rejects(request("https://example.com/", "the service", {}, { maxBytes: 1000 }), /exceeds the size limit/);
    const reply = await request("https://example.com/", "the service", {}, { maxBytes: 1000, truncate: true });
    assert.deepEqual([reply.body.length, reply.truncated], [1000, true]);
  });
});
