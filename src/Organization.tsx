import React, { useEffect, useState } from "react";

type Api = <T>(url: string, options?: RequestInit) => Promise<T>;
type Person = { id: number; email: string; role: string; active: boolean; manager_id: number | null };
type Agent = { id: string; name: string; manager_id: number | null };
type OrganizationData = { users: Person[]; agents: Agent[] };

export function Organization({ api }: { api: Api }) {
  const [data, setData] = useState<OrganizationData | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function load() { setData(await api<OrganizationData>("/organization")); }
  useEffect(() => { load().catch(e => setError(e instanceof Error ? e.message : "Could not load organization")); }, []);
  async function assign(kind: "users" | "agents", id: number | string, value: string) {
    setBusy(true); setError("");
    try {
      await api(`/organization/${kind}/${id}`, { method: "PUT", body: JSON.stringify({ managerId: value ? Number(value) : null }) });
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update assignment"); }
    finally { setBusy(false); }
  }
  if (!data) return <div className="loading">{error || "Loading organization..."}</div>;
  const eligible = data.users.filter(user => user.active && ["admin", "operator"].includes(user.role));
  const manager = (id: number | null) => eligible.find(user => user.id === id);
  const selector = (kind: "users" | "agents", id: string | number, managerId: number | null) =>
    <select aria-label={`Manager for ${kind === "users" ? data.users.find(user => user.id === id)?.email : data.agents.find(agent => agent.id === id)?.name}`}
      value={manager(managerId)?.id ?? ""} disabled={busy} onChange={event => assign(kind, id, event.target.value)}>
      <option value="">{kind === "agents" ? "Administrator fallback" : "No manager"}</option>
      {eligible.filter(person => kind !== "users" || person.id !== id).map(person => <option value={person.id} key={person.id}>{person.email}</option>)}
    </select>;
  function branch(person: Person): React.ReactNode {
    const reports = data!.users.filter(user => user.manager_id === person.id);
    const agents = data!.agents.filter(agent => manager(agent.manager_id)?.id === person.id);
    return <li key={person.id}><div className="organization-node"><strong>{person.email}</strong><small>{person.role}{!person.active ? " · inactive" : ""}</small>
      {selector("users", person.id, person.manager_id)}
      {person.manager_id !== null && !manager(person.manager_id) && <small>Assigned manager is inactive or ineligible</small>}</div>
      {(reports.length > 0 || agents.length > 0) && <ul>{reports.map(branch)}{agents.map(agent => <li key={agent.id}><div className="organization-node agent-node"><strong>{agent.name}</strong><small>Agent</small>{selector("agents", agent.id, agent.manager_id)}</div></li>)}</ul>}</li>;
  }
  const unassigned = data.agents.filter(agent => !manager(agent.manager_id));
  const roots = data.users.filter(person => !data.users.some(user => user.id === person.manager_id));
  return <div><div className="page-heading"><div><span className="eyebrow">YOUR WORKFORCE</span><h1>Organization.</h1><p>Assign reporting lines for people and agents.</p></div></div>
    <div className="notice info">Only an agent's current active manager can decide its approvals. If its manager is unassigned, inactive, or ineligible, any administrator can decide.</div>
    {error && <div className="notice error" role="alert">{error}</div>}
    <section className="panel"><div className="panel-head"><div><span className="eyebrow">REPORTING LINES</span><h2>Org chart</h2></div></div>
      <div className="organization-chart"><ul>{roots.map(branch)}</ul></div>
      <h2>Administrator fallback</h2><p className="field-note">These agents have no active eligible manager.</p>
      {unassigned.length ? <div className="organization-unassigned">{unassigned.map(agent => <div className="organization-node agent-node" key={agent.id}><strong>{agent.name}</strong><small>{agent.manager_id ? "Assigned manager unavailable" : "No manager assigned"}</small>{selector("agents", agent.id, agent.manager_id)}</div>)}</div> : <div className="empty">All agents have an eligible manager.</div>}
    </section>
  </div>;
}
