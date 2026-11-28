import React, { useEffect, useRef, useState } from "react";

type Agent = { id: string; name: string };
type Api = <T>(url: string, options?: RequestInit) => Promise<T>;
type Field = { key: string; label: string; type?: "text" | "secret" | "checkbox" | "select" | "textarea"; required?: boolean; placeholder?: string; help?: string; options?: { value: string; label: string }[] };
type CatalogItem = { id: string; type: string; name: string; description: string; preset?: Record<string, string> };
type Meta = { catalog: CatalogItem[]; types: Record<string, { fields: Field[]; notes: string[] }> };
type ToolSummary = { name: string; approval: boolean };
type Discovered = { name: string; description: string; readOnly: boolean; mode: "off" | "auto" | "approval" };
type Connection = { id: string; type: string; name: string; enabled: boolean; operatorUse: boolean; agentIds: string[]; config: Record<string, unknown>; tools: ToolSummary[]; discovered?: Discovered[] };
export type RunConnection = { id: string; name: string; type: string; category: string; tools: ToolSummary[] };
type Approval = { id: string; run_id: string; agent_name: string; connection_name: string; tool: string; arguments: Record<string, unknown>; status: string; can_decide: boolean;
  requested_email: string | null; decided_email: string | null; result: string | null; created_at: string; decided_at: string | null };

const icons: Record<string, React.ReactNode> = {
  microsoft365: <><rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/></>,
  imap: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/></>,
  jira: <><path d="m12 3 8 8-8 8-8-8 8-8Z"/><path d="m9 11 3 3 3-3"/></>,
  sharepoint: <><circle cx="9" cy="12" r="6"/><circle cx="17" cy="8" r="3"/><circle cx="17" cy="17" r="3"/><path d="M7 14c1 1 4 1 4-1s-4-1-4-3 3-2 4-1"/></>,
  files: <><path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z"/><path d="M8 11h8M8 15h5"/></>,
  network: <><rect x="3" y="3" width="18" height="6" rx="2"/><path d="M7 6h.01M12 9v4M7 17h10M7 13h10v7H7z"/></>,
  s3: <><path d="M5 7h14l-2 13H7L5 7ZM4 4h16v3H4z"/><path d="M10 11v5M14 11v5"/></>,
  azureblob: <><path d="M7 18H6a4 4 0 0 1-.4-8A6 6 0 0 1 17 9a4.5 4.5 0 0 1 1 9h-1"/><ellipse cx="12" cy="14" rx="4" ry="1.5"/><path d="M8 14v4c0 .8 1.8 1.5 4 1.5s4-.7 4-1.5v-4"/></>,
  crm: <><circle cx="9" cy="8" r="3"/><path d="M3 19v-1a6 6 0 0 1 12 0v1M16 5a3 3 0 0 1 0 6M18 13a5 5 0 0 1 3 5v1"/></>,
  accounting: <><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 11h2M14 11h2M8 15h2M14 15h2M8 18h2M14 18h2"/></>,
  mcp: <><path d="M8 9V5M16 9V5M6 9h12v3a6 6 0 0 1-12 0V9ZM12 18v3"/></>
};
export function ConnectionIcon({ id }: { id: string }) {
  return <span className={`integration-icon integration-icon-${id}`}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[id] ?? icons.mcp}</svg></span>;
}
const catalogId = (connection: { type: string; config?: Record<string, unknown>; category?: string }) =>
  connection.type === "mcp" ? String(connection.category ?? connection.config?.category ?? "mcp") : connection.type;
const failure = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const when = (value: string) => new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const toolSummary = (tools: ToolSummary[]) => {
  const gated = tools.filter(tool => tool.approval).length;
  return tools.length ? `${tools.length} tool${tools.length === 1 ? "" : "s"}${gated ? ` · ${gated} need${gated === 1 ? "s" : ""} approval` : ""}` : "No tools enabled";
};

function IntegrationModal({ children, close }: { children: React.ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);
  return <dialog ref={ref} className="modal integration-modal" aria-labelledby="integration-modal-title" onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); close(); } }}>{children}</dialog>;
}

function ConnectionForm({ api, agents, meta, item, connection, done, cancel }: { api: Api; agents: Agent[]; meta: Meta; item: CatalogItem; connection?: Connection; done: (message: string) => Promise<void>; cancel: () => void }) {
  const { fields, notes } = meta.types[item.type];
  const initial = () => Object.fromEntries(fields.map(field => {
    const stored = connection?.config[field.key];
    if (field.type === "checkbox") return [field.key, stored === true];
    if (field.type === "secret") return [field.key, ""];
    if (field.type === "select") return [field.key, typeof stored === "string" ? stored : field.options?.[0]?.value ?? ""];
    return [field.key, Array.isArray(stored) ? stored.join(", ") : stored === undefined || stored === null ? "" : String(stored)];
  })) as Record<string, string | boolean>;
  const [name, setName] = useState(connection?.name ?? "");
  const [values, setValues] = useState(initial);
  const [agentIds, setAgentIds] = useState<string[]>(connection?.agentIds ?? []);
  const [operatorUse, setOperatorUse] = useState(connection?.operatorUse ?? false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (key: string, value: string | boolean) => setValues(previous => ({ ...previous, [key]: value }));
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const body = { name, values: { ...values, ...item.preset }, agentIds, operatorUse };
      if (connection) await api(`/connections/${connection.id}`, { method: "PUT", body: JSON.stringify(body) });
      else await api("/connections", { method: "POST", body: JSON.stringify({ ...body, type: item.type }) });
      await done(connection ? "Connection updated." : item.type === "mcp" ? "Connection saved. Open Tools to discover and enable the server's tools." : "Connection saved. Use Test to check that it works.");
    } catch (e) { setError(failure(e, "Could not save the connection")); }
    finally { setBusy(false); }
  }
  return <section className="form-panel"><div className="modal-head"><div><span className="eyebrow">{item.name.toUpperCase()}</span><h2 id="integration-modal-title">{connection ? `Edit ${connection.name}` : "New connection"}</h2></div><button type="button" className="close" onClick={cancel} aria-label="Close">×</button></div>
    {notes.map((note, index) => <div className={index === 0 ? "notice error" : "notice info"} key={index}>{note}</div>)}
    {error && <div className="notice error" role="alert">{error}</div>}
    <form onSubmit={submit}>
      <label>Connection name<input required maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="A name agents and administrators will recognise"/></label>
      {fields.map(field => field.type === "checkbox"
        ? <label className="check-row" key={field.key}><input type="checkbox" checked={values[field.key] === true} onChange={e => set(field.key, e.target.checked)}/>{field.label}</label>
        : <label key={field.key}>{field.label}
          {field.type === "select" ? <select required={field.required} value={String(values[field.key])} onChange={e => set(field.key, e.target.value)}>{field.options?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
            : field.type === "textarea" ? <textarea rows={4} value={String(values[field.key])} onChange={e => set(field.key, e.target.value)} placeholder={field.placeholder}/>
              : <input type={field.type === "secret" ? "password" : "text"} autoComplete={field.type === "secret" ? "new-password" : "off"} required={field.required && !(connection && field.type === "secret")}
                value={String(values[field.key])} onChange={e => set(field.key, e.target.value)} placeholder={connection && field.type === "secret" ? "Leave blank to keep the stored value" : field.placeholder}/>}
          {field.help && <span className="field-help">{field.help}</span>}</label>)}
      <fieldset className="agent-checks"><legend>Agents permitted to use this connection</legend>
        {agents.map(agent => <label className="check-row" key={agent.id}><input type="checkbox" checked={agentIds.includes(agent.id)} onChange={e => setAgentIds(previous => e.target.checked ? [...previous, agent.id] : previous.filter(id => id !== agent.id))}/>{agent.name}</label>)}
        <span className="field-help">Access is enforced by the server on every task. An agent that is not selected here cannot use this connection.</span></fieldset>
      <label className="check-row"><input type="checkbox" checked={operatorUse} onChange={e => setOperatorUse(e.target.checked)}/>Operators may use this connection when running the permitted agents (otherwise administrators only)</label>
      <div className="form-actions"><button type="button" className="button outlined" onClick={cancel}>Cancel</button><button className="button dark" disabled={busy}>{busy ? "Checking..." : "Save connection"}</button></div>
    </form></section>;
}

function McpTools({ api, connection, done, close }: { api: Api; connection: Connection; done: (message: string) => Promise<void>; close: () => void }) {
  const [tools, setTools] = useState<Discovered[]>(connection.discovered ?? []);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [busy, setBusy] = useState(false);
  async function discover() {
    setBusy(true); setError(""); setInfo("");
    try {
      const result = await api<Connection & { skipped: number; revoked: string[] }>(`/connections/${connection.id}/discover`, { method: "POST" });
      setTools(result.discovered ?? []);
      setInfo(`Found ${result.discovered?.length ?? 0} tool(s).${result.skipped ? ` ${result.skipped} could not be used (unsupported name or oversized definition).` : ""}${result.revoked.length ? ` Switched off because they changed or were removed: ${result.revoked.join(", ")}.` : ""}`);
    } catch (e) { setError(failure(e, "Discovery failed")); }
    finally { setBusy(false); }
  }
  async function save() {
    setBusy(true); setError("");
    try {
      await api(`/connections/${connection.id}/tools`, { method: "PUT", body: JSON.stringify({ tools: Object.fromEntries(tools.map(tool => [tool.name, tool.mode])) }) });
      await done("MCP tool selection saved.");
    } catch (e) { setError(failure(e, "Could not save the tool selection")); }
    finally { setBusy(false); }
  }
  return <section className="form-panel"><div className="modal-head"><div><span className="eyebrow">MCP TOOLS · {connection.name.toUpperCase()}</span><h2 id="integration-modal-title">Choose what agents may do</h2></div><button type="button" className="close" onClick={close} aria-label="Close">×</button></div>
    <div className="integration-modal-toolbar"><button className="button outlined" type="button" disabled={busy} onClick={discover}>{busy ? "Working..." : tools.length ? "Discover again" : "Discover tools"}</button></div>
    <div className="notice info">Tools are off until you enable them. “Needs approval” queues each call for the agent's manager; “Runs automatically” lets the agent call the tool during a task. Use automatic only for tools that read data. A server’s own “read-only” label is a hint, not a guarantee.</div>
    {error && <div className="notice error" role="alert">{error}</div>}{info && <div className="notice success" role="status">{info}</div>}
    {tools.length === 0 ? <div className="empty">No tools discovered yet. Select “Discover tools” to ask the server what it offers.</div> : <div className="table-wrap"><table><thead><tr><th>TOOL</th><th>DESCRIPTION</th><th>ACCESS</th></tr></thead><tbody>
      {tools.map(tool => <tr key={tool.name}><td><strong>{tool.name}</strong>{tool.readOnly && <small className="table-detail">Server labels this read-only</small>}</td><td>{tool.description || "No description provided"}</td>
        <td><select aria-label={`Access for ${tool.name}`} value={tool.mode} onChange={e => setTools(previous => previous.map(item => item.name === tool.name ? { ...item, mode: e.target.value as Discovered["mode"] } : item))}><option value="off">Off</option><option value="approval">Needs approval</option><option value="auto">Runs automatically</option></select></td></tr>)}
    </tbody></table></div>}
    <div className="form-actions"><button type="button" className="button outlined" onClick={close}>Close</button><button type="button" className="button dark" disabled={busy || !tools.length} onClick={save}>Save tool selection</button></div></section>;
}

export function Integrations({ api, agents }: { api: Api; agents: Agent[] }) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  const [editing, setEditing] = useState<{ item: CatalogItem; connection?: Connection } | null>(null);
  const [toolsFor, setToolsFor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  async function load() { setConnections(await api<Connection[]>("/connections")); setConnectionsLoaded(true); }
  useEffect(() => { Promise.all([api<Meta>("/connectors").then(setMeta), load()]).catch(e => setError(failure(e, "Could not load integrations"))); }, []);
  async function act(connection: Connection, action: "test" | "toggle" | "delete") {
    if (action === "delete" && !window.confirm(`Delete "${connection.name}"? Pending approvals for it are cancelled. This does not revoke the credential in the connected system.`)) return;
    setBusy(connection.id); setError(""); setMessage("");
    try {
      if (action === "test") {
        const result = await api<{ ok: boolean; message: string }>(`/connections/${connection.id}/test`, { method: "POST" });
        if (result.ok) setMessage(`${connection.name}: ${result.message}`); else setError(`${connection.name}: ${result.message}`);
      } else if (action === "toggle") {
        await api(`/connections/${connection.id}`, { method: "PUT", body: JSON.stringify({ enabled: !connection.enabled }) });
        setMessage(connection.enabled ? "Connection disabled. Tasks already running may finish their current step." : "Connection enabled.");
      } else {
        await api(`/connections/${connection.id}`, { method: "DELETE" });
        setMessage("Connection deleted. Revoke its credential in the connected system separately.");
        if (editing?.connection?.id === connection.id) setEditing(null);
        if (toolsFor === connection.id) setToolsFor(null);
      }
      await load();
    } catch (e) { setError(failure(e, "The action failed")); }
    finally { setBusy(""); }
  }
  async function finished(text: string) { await load(); setEditing(null); setToolsFor(null); setMessage(text); setError(""); }
  if (!meta) return <div className="loading">{error || "Loading integrations..."}</div>;
  const itemFor = (connection: Connection) => meta.catalog.find(item => item.id === catalogId(connection)) ?? meta.catalog.find(item => item.type === connection.type)!;
  const toolConnection = connections.find(connection => connection.id === toolsFor);
  return <div><div className="page-heading"><div><span className="eyebrow">BUSINESS SERVICES</span><h1>Integrations.</h1><p>Connect business systems and decide which agents may use them.</p></div></div>
    <div className="notice info">Agents use a connection only during a task run with a live model provider, and only when the connection is assigned to that agent. Actions that change data, such as sending email, wait in Approvals until the agent's manager decides.</div>
    <div className="integration-grid" aria-label="Integration catalog">
      {meta.catalog.map(item => { const count = connections.filter(connection => catalogId(connection) === item.id).length; return <article className="integration-card" key={item.id}>
        <div className="integration-card-top"><ConnectionIcon id={item.id}/><span className={`integration-status ${count ? "available" : ""}`}>{count ? `${count} connected` : "Not connected"}</span></div>
        <h2>{item.name}</h2><p>{item.description}</p>
        <button className="button outlined" type="button" onClick={() => { setToolsFor(null); setEditing({ item }); setMessage(""); }}>Add connection</button>
      </article>; })}
    </div>
    {error && <div className="notice error" role="alert">{error}</div>}{message && <div className="notice success" role="status">{message}</div>}
    {editing && <IntegrationModal close={() => setEditing(null)}><ConnectionForm key={`${editing.item.id}:${editing.connection?.id ?? "new"}`} api={api} agents={agents} meta={meta} item={editing.item} connection={editing.connection} done={finished} cancel={() => setEditing(null)}/></IntegrationModal>}
    {toolConnection && <IntegrationModal close={() => setToolsFor(null)}><McpTools key={toolConnection.id} api={api} connection={toolConnection} done={finished} close={() => setToolsFor(null)}/></IntegrationModal>}
    <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">CONFIGURED CONNECTIONS</span><h2>Your connections</h2></div></div>
      {!connectionsLoaded ? <div className="empty">{error ? "Connections could not be loaded." : "Loading connections..."}</div> : connections.length === 0 ? <div className="empty">No connections yet. Choose a service above to add one.</div> : <div className="table-wrap"><table><thead><tr><th>CONNECTION</th><th>PERMITTED AGENTS</th><th>CAPABILITIES</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>
        {connections.map(connection => <tr key={connection.id}>
          <td><div className="connection-name"><ConnectionIcon id={catalogId(connection)}/><div><strong>{connection.name}</strong><small className="table-detail">{itemFor(connection).name}{connection.operatorUse ? " · operators allowed" : ""}</small></div></div></td>
          <td>{connection.agentIds.length ? connection.agentIds.map(id => agents.find(agent => agent.id === id)?.name ?? id).join(", ") : "None"}</td>
          <td>{toolSummary(connection.tools)}</td>
          <td><span className={`status ${connection.enabled ? "" : "failed"}`}>{connection.enabled ? "Enabled" : "Disabled"}</span></td>
          <td className="row-actions"><button className="text-button" disabled={!!busy} onClick={() => act(connection, "test")}>{busy === connection.id ? "Working..." : "Test"}</button>
            {connection.type === "mcp" && <button className="text-button" disabled={!!busy} onClick={() => { setEditing(null); setToolsFor(connection.id); }}>Tools</button>}
            <button className="text-button" disabled={!!busy} onClick={() => { setToolsFor(null); setEditing({ item: itemFor(connection), connection }); }}>Edit</button>
            <button className="text-button" disabled={!!busy} onClick={() => act(connection, "toggle")}>{connection.enabled ? "Disable" : "Enable"}</button>
            <button className="text-button" disabled={!!busy} onClick={() => act(connection, "delete")}>Delete</button></td></tr>)}
      </tbody></table></div>}</section>
    <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">AGENT ACCESS</span><h2>Agent integration map</h2></div></div>
      <p className="field-note">Connections assigned to each agent. Disabled connections remain assigned but cannot be used.</p>
      {!connectionsLoaded ? <div className="empty">{error ? "Connections could not be loaded." : "Loading connections..."}</div> : agents.length === 0 ? <div className="empty">No agents yet.</div> : <div className="table-wrap"><table><thead><tr><th>AGENT</th><th>ASSIGNED CONNECTIONS</th></tr></thead><tbody>
        {agents.map(agent => { const assigned = connections.filter(connection => connection.agentIds.includes(agent.id)); return <tr key={agent.id}>
          <td><strong>{agent.name}</strong></td><td>{assigned.length ? <div className="agent-integration-list">{assigned.map(connection => <span className="agent-integration" key={connection.id}>{connection.name}{!connection.enabled && <span className="status failed">Disabled</span>}</span>)}</div> : "No connections assigned"}</td>
        </tr>; })}
      </tbody></table></div>}</section>
  </div>;
}

export function Approvals({ api }: { api: Api }) {
  const [items, setItems] = useState<Approval[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  async function load() { setItems(await api<Approval[]>("/approvals")); }
  useEffect(() => { load().catch(e => setError(failure(e, "Could not load approvals"))); }, []);
  async function decide(item: Approval, decision: "approve" | "reject") {
    if (decision === "approve" && !window.confirm(`Perform "${item.tool}" on ${item.connection_name} now, exactly as shown? This cannot be undone from the portal.`)) return;
    setBusy(item.id); setError(""); setMessage("");
    try {
      const result = await api<{ status: string; result?: string }>(`/approvals/${item.id}/${decision}`, { method: "POST" });
      if (result.status === "failed") setError(`The action failed: ${result.result ?? ""}`);
      else setMessage(result.status === "executed" ? `Done: ${result.result ?? "the action was performed."}` : "Request rejected. Nothing was performed.");
    } catch (e) { setError(failure(e, "The decision could not be recorded")); }
    finally { setBusy(""); await load().catch(() => undefined); }
  }
  const pending = items.filter(item => item.status === "pending");
  const history = items.filter(item => item.status !== "pending");
  const card = (item: Approval) => <article className="approval" key={item.id}>
    <div className="approval-head"><div><strong>{item.tool}</strong> on {item.connection_name}<small className="table-detail">Requested by agent {item.agent_name} · run started by {item.requested_email ?? "unknown"} · {when(item.created_at)}</small></div><span className={`status ${["failed", "rejected", "cancelled", "expired"].includes(item.status) ? "failed" : ""}`}>{item.status}</span></div>
    <pre className="approval-arguments">{JSON.stringify(item.arguments, null, 2)}</pre>
    {item.result && <div className="field-help">{item.result}</div>}
    {item.decided_email && <small className="table-detail">Decided by {item.decided_email}{item.decided_at ? ` · ${when(item.decided_at)}` : ""}</small>}
    {item.status === "pending" && item.can_decide && <div className="form-actions"><button className="button outlined" disabled={!!busy} onClick={() => decide(item, "reject")}>Reject</button><button className="button dark" disabled={!!busy} onClick={() => decide(item, "approve")}>{busy === item.id ? "Working..." : "Approve and perform"}</button></div>}
  </article>;
  return <div><div className="page-heading"><div><span className="eyebrow">HUMAN IN THE LOOP</span><h1>Approvals.</h1><p>Agents can ask for actions that change data. Nothing happens until their manager approves the exact request.</p></div></div>
    <div className="notice info">Review the content carefully: it was written by a model and may have been influenced by untrusted text it read. Requests expire after 72 hours.</div>
    {error && <div className="notice error" role="alert">{error}</div>}{message && <div className="notice success" role="status">{message}</div>}
    <section className="panel"><div className="panel-head"><div><span className="eyebrow">AWAITING A DECISION</span><h2>Pending requests</h2></div></div>{pending.length ? pending.map(card) : <div className="empty">Nothing is waiting for approval.</div>}</section>
    <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">DECIDED</span><h2>History</h2></div><span className="subtle">Most recent 100 requests</span></div>{history.length ? history.map(card) : <div className="empty">Decisions will appear here.</div>}</section>
  </div>;
}
