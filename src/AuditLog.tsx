import React, { useEffect, useState } from "react";

type Event = {
  id: string; action: string; detail: string; actor_email: string | null;
  target_type: string | null; target_id: string | null; created_at: string;
};
type Page = { events: Event[]; next: string | null };
type Api = <T>(url: string, options?: RequestInit) => Promise<T>;

function csvCell(value: string) {
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function AuditLog({ api }: { api: Api }) {
  const [action, setAction] = useState("");
  const [filter, setFilter] = useState("");
  const [events, setEvents] = useState<Event[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function load(cursor?: string, selected = filter) {
    setLoading(true); setError("");
    const query = new URLSearchParams({ limit: "50" });
    if (selected) query.set("action", selected);
    if (cursor) query.set("before", cursor);
    try {
      const result = await api<Page>(`/audit?${query}`);
      setEvents(previous => cursor ? [...previous, ...result.events] : result.events);
      setNext(result.next);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load audit events"); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  function download() {
    const rows = [["ID", "UTC time", "Action", "Actor", "Target type", "Target ID", "Detail"],
      ...events.map(e => [e.id, e.created_at, e.action, e.actor_email ?? "", e.target_type ?? "", e.target_id ?? "", e.detail])];
    const data = rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
    const url = URL.createObjectURL(new Blob([data], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url; link.download = "agentmaster-audit-loaded.csv"; link.click();
    URL.revokeObjectURL(url);
  }
  return <section className="panel spaced">
    <div className="panel-head"><div><span className="eyebrow">AUDIT HISTORY</span><h2>Search audit events</h2></div>
      <button className="button outlined" onClick={download} disabled={!events.length}>Export loaded CSV</button></div>
    <p className="form-description">Search by exact action. CSV contains only the events currently loaded. Earlier events may not have actor or target details.</p>
    <form className="audit-filter" onSubmit={e => { e.preventDefault(); const value = action.trim(); setFilter(value); void load(undefined, value); }}>
      <label>Action <input value={action} onChange={e => setAction(e.target.value)} placeholder="e.g. agent.updated" maxLength={80}/></label>
      <button className="button dark" disabled={loading}>Search</button>
    </form>
    {error && <div className="notice error" role="alert">{error}</div>}
    <div className="table-wrap"><table><thead><tr><th>TIME</th><th>ACTION</th><th>ACTOR</th><th>TARGET</th><th>DETAIL</th></tr></thead>
      <tbody>{events.map(e => <tr key={e.id}><td>{new Date(e.created_at).toLocaleString()}</td><td>{e.action}</td><td>{e.actor_email ?? "Not recorded"}</td><td>{e.target_type ? `${e.target_type}: ${e.target_id}` : "Not recorded"}</td><td>{e.detail}</td></tr>)}</tbody></table></div>
    {!events.length && !loading && <div className="empty">No matching audit events.</div>}
    {next && <button className="button outlined" disabled={loading} onClick={() => void load(next)}>Load older events</button>}
  </section>;
}
