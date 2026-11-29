import React, { useCallback, useEffect, useRef, useState } from "react";

type Api = <T>(url: string, options?: RequestInit) => Promise<T>;
type Provider = { name: string; model: string; configured: boolean };
type AutoAgent = {
  id: string; name: string; description: string; managerEmail: string | null; enabled: boolean; objective: string; intervalMinutes: number;
  nextRunAt: string | null; pausedUntil: string | null; pauseReason: string | null; provider: string; connectionIds: string[];
  consentEmail: string | null; consentAt: string | null; memoryEnabled: boolean; delegates: string[]; memoryCount: number; openTasks: number; autonomousRuns: number;
};
type Task = { id: string; agent_id: string; agent_name: string; kind: string; title: string; status: string; depth: number; result: string | null; run_id: string | null; created_at: string; completed_at: string | null; requested_by_name: string | null };
type Step = { id: string; position: number; description: string; status: string; result: string | null };
type Goal = { id: string; agent_id: string; agent_name: string; title: string; objective: string; status: string; error: string | null; summary: string | null; created_email: string; created_at: string; steps: Step[] };
type Trigger = { id: string; agent_id: string; connection_name: string; connection_type: string; instructions: string; interval_minutes: number; enabled: boolean; last_checked_at: string | null; next_check_at: string; last_error: string | null; watching: boolean };
type Connection = { id: string; name: string; type: string; enabled: boolean; agentIds: string[]; watchable: boolean };
type Data = { agents: AutoAgent[]; tasks: Task[]; goals: Goal[]; triggers: Trigger[]; connections: Connection[]; limits: { minInterval: number; maxDepth: number } };
type Memory = { id: string; content: string; source: string; author: string | null; created_at: string };

const when = (value: string | null) => value ? new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const failure = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const KIND: Record<string, string> = { schedule: "Scheduled", trigger: "Event", followup: "Follow-up", delegation: "Delegated", goal: "Goal" };
const every = (minutes: number) => minutes % 1440 === 0 ? `every ${minutes / 1440} day(s)` : minutes % 60 === 0 ? `every ${minutes / 60} hour(s)` : `every ${minutes} min`;

function Modal({ title, eyebrow, close, children }: { title: string; eyebrow: string; close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => { dialog?.close(); }; }, []);
  return <dialog ref={ref} className="modal integration-modal" aria-labelledby="autonomy-modal-title" onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); close(); } }}>
    <div className="modal-head"><div><span className="eyebrow">{eyebrow}</span><h2 id="autonomy-modal-title">{title}</h2></div><button type="button" className="close" onClick={close} aria-label="Close">×</button></div>
    {children}
  </dialog>;
}

function status(agent: AutoAgent): { label: string; tone: string } {
  if (!agent.enabled) return { label: "OFF", tone: "off" };
  if (agent.pausedUntil) return { label: "PAUSED", tone: "paused" };
  return { label: agent.objective ? "WORKING" : "ON CALL", tone: "working" };
}

export function Autonomy({ api, providers, canEdit, changed }: { api: Api; providers: Provider[]; canEdit: boolean; changed: () => Promise<void> }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<AutoAgent | null>(null);
  const [memoryOf, setMemoryOf] = useState<AutoAgent | null>(null);
  const [creating, setCreating] = useState<"goal" | "trigger" | null>(null);
  const load = useCallback(async () => { setData(await api<Data>("/autonomy")); }, [api]);
  useEffect(() => {
    load().catch(e => setError(failure(e, "Could not load autonomous work")));
    // Agents work in the background, so the page keeps itself current.
    const timer = setInterval(() => { load().catch(() => undefined); }, 5000);
    return () => clearInterval(timer);
  }, [load]);
  async function act(url: string, message: string, method = "POST") {
    setError(""); setNotice("");
    try { await api(url, { method }); setNotice(message); await load(); await changed(); } catch (e) { setError(failure(e, "The action failed")); }
  }
  if (!data) return <div className="loading">{error || "Loading autonomous work..."}</div>;
  const name = (id: string) => data.agents.find(agent => agent.id === id)?.name ?? id;
  const working = data.agents.filter(agent => agent.enabled && !agent.pausedUntil).length;
  const open = data.tasks.filter(task => task.status === "queued" || task.status === "running").length;
  const done = data.tasks.filter(task => task.status === "done").length;
  return <>
    <div className="page-heading"><div><span className="eyebrow">YOUR AGENTS, WORKING ON THEIR OWN</span><h1>Autonomy.</h1><p>Give agents a standing objective, events to react to and goals to complete. They remember, delegate to each other and follow through after their manager decides.</p></div>
      {canEdit && <div className="autonomy-actions"><button className="button outlined" onClick={() => setCreating("trigger")}>New trigger</button><button className="button dark" onClick={() => setCreating("goal")}>New goal</button></div>}</div>
    {error && <div className="notice error" role="alert">{error}</div>}
    {notice && <div className="notice success" role="status">{notice}</div>}
    <div className="notice info">Agents only work on their own when autonomy is switched on. Anything that changes data still waits in the manager’s approval queue; once the manager decides, the agent picks the work back up. Every autonomous run is budget-checked and audited exactly like a person’s.</div>
    <div className="stats autonomy-stats">
      <div className="stat"><div className="stat-top"><span>WORKING ON THEIR OWN</span></div><strong>{String(working).padStart(2, "0")}</strong><small>of {data.agents.length} agents</small></div>
      <div className="stat"><div className="stat-top"><span>IN THE QUEUE</span></div><strong>{String(open).padStart(2, "0")}</strong><small>Tasks waiting or in progress</small></div>
      <div className="stat"><div className="stat-top"><span>RECENTLY COMPLETED</span></div><strong>{String(done).padStart(2, "0")}</strong><small>Of the last {data.tasks.length} tasks</small></div>
      <div className="stat"><div className="stat-top"><span>GOALS IN PROGRESS</span></div><strong>{String(data.goals.filter(goal => ["planning", "active", "paused"].includes(goal.status)).length).padStart(2, "0")}</strong><small>Multi-step objectives</small></div>
    </div>

    <div className="autonomy-grid">{data.agents.map(agent => {
      const state = status(agent);
      return <article className="panel autonomy-card" key={agent.id}>
        <div className="autonomy-card-head"><div><h2>{agent.name}</h2><small>Reports to {agent.managerEmail ?? "the administrators"}</small></div><span className={`autonomy-state ${state.tone}`}><i/>{state.label}</span></div>
        <p className="autonomy-objective">{agent.objective || (agent.enabled ? "No standing objective — reacts to events, goals, delegated work and follow-ups." : "Not working on its own.")}</p>
        {agent.pausedUntil && <div className="notice error">Paused until {when(agent.pausedUntil)}{agent.pauseReason ? `: ${agent.pauseReason}` : ""}</div>}
        <dl className="autonomy-facts">
          <div><dt>Check-ins</dt><dd>{agent.enabled && agent.objective ? `${every(agent.intervalMinutes)} · next ${when(agent.nextRunAt)}` : "—"}</dd></div>
          <div><dt>Model</dt><dd>{agent.provider === "demo" ? "Simulated (demo)" : agent.provider}{agent.connectionIds.length ? ` · ${agent.connectionIds.length} system(s)` : ""}</dd></div>
          <div><dt>Memory</dt><dd>{agent.memoryEnabled ? `${agent.memoryCount} note(s)` : "Off"}</dd></div>
          <div><dt>Can delegate to</dt><dd>{agent.delegates.length ? agent.delegates.map(name).join(", ") : "Nobody"}</dd></div>
          <div><dt>Autonomous runs</dt><dd>{agent.autonomousRuns} this month · {agent.openTasks} open</dd></div>
        </dl>
        <div className="autonomy-card-actions">
          {canEdit && <button className="button outlined" onClick={() => setEditing(agent)}>Configure</button>}
          <button className="button soft" onClick={() => setMemoryOf(agent)}>Memory</button>
          {canEdit && agent.enabled && agent.objective && !agent.pausedUntil && <button className="button soft" onClick={() => act(`/agents/${agent.id}/autonomy/run-now`, `${agent.name} will check in shortly.`)}>Check in now</button>}
          {canEdit && agent.pausedUntil && <button className="button dark" onClick={() => act(`/agents/${agent.id}/autonomy/resume`, `${agent.name} resumed.`)}>Resume</button>}
        </div>
      </article>;
    })}</div>

    <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">MULTI-STEP WORK</span><h2>Goals</h2></div></div>
      {data.goals.length ? data.goals.map(goal => {
        const finished = goal.steps.filter(step => step.status === "done").length;
        return <div className="goal" key={goal.id}>
          <div className="goal-head"><div><strong>{goal.title}</strong><small className="table-detail">{goal.agent_name} · set by {goal.created_email} · {when(goal.created_at)}</small></div>
            <div className="goal-controls"><span className={`status ${goal.status}`}>{goal.status}</span>
              {canEdit && goal.status === "paused" && <button className="text-button" onClick={() => act(`/goals/${goal.id}/resume`, "Goal resumed.")}>Resume</button>}
              {canEdit && ["planning", "active", "paused"].includes(goal.status) && <button className="text-button" onClick={() => act(`/goals/${goal.id}/cancel`, "Goal cancelled.")}>Cancel</button>}</div></div>
          {goal.steps.length > 0 && <div className="progress goal-progress"><div style={{ width: `${finished / goal.steps.length * 100}%` }}/></div>}
          {goal.status === "planning" && <p className="field-note">The agent is planning the steps…</p>}
          {goal.error && <small className="table-error">{goal.error}</small>}
          <ol className="goal-steps">{goal.steps.map(step => <li key={step.id} className={step.status}><span>{step.description}</span><em>{step.status}</em>
            {step.result && <details><summary>Outcome</summary><pre>{step.result}</pre></details>}</li>)}</ol>
          {goal.summary && <details><summary>Final outcome</summary><pre>{goal.summary}</pre></details>}
        </div>;
      }) : <div className="empty">No goals yet. Give an agent an outcome to achieve and it will plan and work through the steps.</div>}
    </section>

    <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">REACTING TO EVENTS</span><h2>Triggers</h2></div></div>
      {data.triggers.length ? <div className="table-wrap"><table><thead><tr><th>AGENT</th><th>WATCHES</th><th>WHAT TO DO</th><th>LAST CHECK</th><th/></tr></thead><tbody>
        {data.triggers.map(trigger => <tr key={trigger.id}><td><strong>{name(trigger.agent_id)}</strong></td>
          <td>{trigger.connection_name}<small className="table-detail">{every(trigger.interval_minutes)}{trigger.enabled ? "" : " · disabled"}</small></td>
          <td>{trigger.instructions}</td>
          <td>{when(trigger.last_checked_at)}{!trigger.watching && trigger.enabled && <small className="table-detail">Learning what is already there</small>}{trigger.last_error && <small className="table-error">{trigger.last_error}</small>}</td>
          <td>{canEdit && <><button className="text-button" onClick={async () => { setError(""); try { await api(`/triggers/${trigger.id}`, { method: "PUT", body: JSON.stringify({ enabled: !trigger.enabled }) }); await load(); } catch (e) { setError(failure(e, "Could not update trigger")); } }}>{trigger.enabled ? "Disable" : "Enable"}</button>
            <button className="text-button" onClick={() => act(`/triggers/${trigger.id}`, "Trigger deleted.", "DELETE")}>Delete</button></>}</td></tr>)}
      </tbody></table></div> : <div className="empty">No triggers yet. A trigger watches a connected mailbox, Jira project or folder and gives the agent a task when something new arrives.</div>}
    </section>

    <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">WHAT THE AGENTS ARE DOING</span><h2>Work queue</h2></div><span className="subtle">Refreshes every few seconds</span></div>
      {data.tasks.length ? <div className="table-wrap"><table><thead><tr><th>AGENT</th><th>TASK</th><th>STATUS</th><th>QUEUED</th><th/></tr></thead><tbody>
        {data.tasks.map(task => <tr key={task.id}><td><strong>{task.agent_name}</strong><small className="table-detail">{KIND[task.kind] ?? task.kind}{task.requested_by_name ? ` · from ${task.requested_by_name}` : ""}</small></td>
          <td>{task.title}{task.result && <details><summary>{task.status === "failed" ? "Error" : "Outcome"}</summary><pre>{task.result}</pre></details>}</td>
          <td><span className={`status ${task.status}`}>{task.status}</span></td>
          <td>{when(task.created_at)}</td>
          <td>{canEdit && task.status === "queued" && <button className="text-button" onClick={() => act(`/tasks/${task.id}/cancel`, "Task cancelled.")}>Cancel</button>}</td></tr>)}
      </tbody></table></div> : <div className="empty">Nothing yet. Switch on autonomy for an agent and its work appears here.</div>}
    </section>

    {editing && <SettingsModal api={api} agent={editing} data={data} providers={providers} close={() => setEditing(null)} saved={async message => { setEditing(null); setNotice(message); await load(); await changed(); }}/>}
    {memoryOf && <MemoryModal api={api} agent={memoryOf} canEdit={canEdit} close={async () => { setMemoryOf(null); await load(); }}/>}
    {creating === "goal" && <GoalModal api={api} data={data} close={() => setCreating(null)} saved={async () => { setCreating(null); setNotice("Goal created. The agent will plan it shortly."); await load(); }}/>}
    {creating === "trigger" && <TriggerModal api={api} data={data} close={() => setCreating(null)} saved={async () => { setCreating(null); setNotice("Trigger created. The first check only learns what is already there."); await load(); }}/>}
  </>;
}

function SettingsModal({ api, agent, data, providers, close, saved }: { api: Api; agent: AutoAgent; data: Data; providers: Provider[]; close: () => void; saved: (message: string) => Promise<void> }) {
  const [enabled, setEnabled] = useState(agent.enabled);
  const [objective, setObjective] = useState(agent.objective);
  const [interval, setInterval] = useState(String(agent.intervalMinutes));
  const [provider, setProvider] = useState(agent.provider);
  const [connections, setConnections] = useState<string[]>(agent.connectionIds);
  const [consent, setConsent] = useState(false);
  const [memory, setMemory] = useState(agent.memoryEnabled);
  const [delegates, setDelegates] = useState<string[]>(agent.delegates);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const available = data.connections.filter(connection => connection.enabled && connection.agentIds.includes(agent.id));
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(item => item !== id) : [...list, id];
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await api(`/agents/${agent.id}/autonomy`, { method: "PUT", body: JSON.stringify({ enabled, objective, intervalMinutes: Number(interval), provider,
        connectionIds: provider === "demo" ? [] : connections, confirmDataSharing: consent, memoryEnabled: memory, delegates }) });
      await saved(`Saved autonomy settings for ${agent.name}.`);
    } catch (e) { setError(failure(e, "Could not save settings")); } finally { setBusy(false); }
  }
  return <Modal title={`${agent.name}: working on its own`} eyebrow="AUTONOMY" close={close}><form className="form-panel" onSubmit={submit}>
    {error && <div className="notice error" role="alert">{error}</div>}
    <label className="check-row"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)}/> Let this agent work on its own</label>
    <span className="field-help">When off, the agent only works when a person runs it, and any queued autonomous tasks are cancelled.</span>
    <label>Standing objective<textarea rows={4} maxLength={4000} value={objective} onChange={e => setObjective(e.target.value)} placeholder="e.g. Keep the support inbox under control: draft replies to new customer emails and flag anything urgent."/></label>
    <span className="field-help">Leave blank if the agent should only react to triggers, goals and delegated work.</span>
    <label>Check in every (minutes)<input type="number" min={data.limits.minInterval} max={10080} required value={interval} onChange={e => setInterval(e.target.value)}/></label>
    <label>Model provider<select value={provider} onChange={e => setProvider(e.target.value)}>{providers.filter(item => item.configured).map(item => <option key={item.name} value={item.name}>{item.name === "demo" ? "Simulated (demo, no cost)" : `${item.name === "ollama" ? "Ollama" : item.name} · ${item.model}`}</option>)}</select></label>
    {provider !== "demo" && <>
      <label>Business systems it may use on its own</label>
      {available.length ? available.map(connection => <label className="check-row" key={connection.id}><input type="checkbox" checked={connections.includes(connection.id)} onChange={() => setConnections(toggle(connections, connection.id))}/> {connection.name}</label>)
        : <span className="field-help">No enabled connections are assigned to this agent under Integrations.</span>}
      {connections.length > 0 && <label className="check-row"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)}/> I confirm data from these systems may be sent to {provider} when the agent works on its own</label>}
      {agent.consentEmail && <span className="field-help">Previously confirmed by {agent.consentEmail} on {when(agent.consentAt)}.</span>}
    </>}
    <label className="check-row"><input type="checkbox" checked={memory} onChange={e => setMemory(e.target.checked)}/> Remember notes and recent work between tasks</label>
    <span className="field-help">Memory is included in what is sent to the model provider.</span>
    <label>Colleagues it may delegate to</label>
    {data.agents.filter(other => other.id !== agent.id).map(other => <label className="check-row" key={other.id}><input type="checkbox" checked={delegates.includes(other.id)} onChange={() => setDelegates(toggle(delegates, other.id))}/> {other.name}{!other.enabled && <small className="table-detail">&nbsp;(autonomy off — cannot take work yet)</small>}</label>)}
    <div className="form-actions"><button type="button" className="button outlined" onClick={close}>Cancel</button><button className="button dark" disabled={busy}>{busy ? "Saving..." : "Save"}</button></div>
  </form></Modal>;
}

function MemoryModal({ api, agent, canEdit, close }: { api: Api; agent: AutoAgent; canEdit: boolean; close: () => void }) {
  const [items, setItems] = useState<Memory[] | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { setItems(await api<Memory[]>(`/agents/${agent.id}/memories`)); }, [api, agent.id]);
  useEffect(() => { load().catch(e => setError(failure(e, "Could not load memory"))); }, [load]);
  async function run(work: () => Promise<unknown>) { setError(""); try { await work(); await load(); } catch (e) { setError(failure(e, "The action failed")); } }
  return <Modal title={`What ${agent.name} remembers`} eyebrow="MEMORY" close={close}>
    {error && <div className="notice error" role="alert">{error}</div>}
    <p className="field-note">Notes are kept in this workspace’s own database. When working on its own, the agent also recalls its five most recent completed tasks. {agent.memoryEnabled ? "" : "Memory is currently switched off for this agent."}</p>
    {canEdit && <form className="form-panel memory-form" onSubmit={event => { event.preventDefault(); void run(async () => { await api(`/agents/${agent.id}/memories`, { method: "POST", body: JSON.stringify({ content: note }) }); setNote(""); }); }}>
      <label>Teach the agent something<textarea rows={2} maxLength={1000} required value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. Acme Ltd is a priority customer; always reply within one hour."/></label>
      <div className="form-actions"><button className="button dark">Add note</button></div></form>}
    {!items ? <div className="loading">Loading...</div> : items.length ? <ul className="memory-list">{items.map(item => <li key={item.id}><div><p>{item.content}</p><small className="table-detail">{item.source === "agent" ? "Saved by the agent" : item.source === "goal" ? "Learned from a goal" : `Added by ${item.author}`} · {when(item.created_at)}</small></div>
      {canEdit && <button className="text-button" onClick={() => run(() => api(`/memories/${item.id}`, { method: "DELETE" }))}>Forget</button>}</li>)}</ul>
      : <div className="empty">Nothing remembered yet.</div>}
    <div className="form-actions">{canEdit && items && items.length > 0 && <button className="button outlined" onClick={() => { if (window.confirm(`Forget everything ${agent.name} remembers?`)) void run(() => api(`/agents/${agent.id}/memories`, { method: "DELETE" })); }}>Forget everything</button>}<button className="button dark" onClick={close}>Done</button></div>
  </Modal>;
}

function GoalModal({ api, data, close, saved }: { api: Api; data: Data; close: () => void; saved: () => Promise<void> }) {
  const [agentId, setAgentId] = useState(data.agents.find(agent => agent.enabled)?.id ?? data.agents[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [error, setError] = useState("");
  const agent = data.agents.find(item => item.id === agentId);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError("");
    try { await api("/goals", { method: "POST", body: JSON.stringify({ agentId, title, objective }) }); await saved(); } catch (e) { setError(failure(e, "Could not create goal")); }
  }
  return <Modal title="Give an agent a goal" eyebrow="GOALS" close={close}><form className="form-panel" onSubmit={submit}>
    {error && <div className="notice error" role="alert">{error}</div>}
    <label>Agent<select value={agentId} onChange={e => setAgentId(e.target.value)}>{data.agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    {agent && !agent.enabled && <div className="notice info">{agent.name} is not working on its own yet; the goal will wait until autonomy is switched on.</div>}
    <label>Goal<input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Prepare the quarterly supplier review"/></label>
    <label>What does “done” look like?<textarea required rows={4} maxLength={4000} value={objective} onChange={e => setObjective(e.target.value)} placeholder="Describe the outcome, any constraints and who it is for."/></label>
    <span className="field-help">The agent breaks the goal into steps and works through them one at a time. If a step fails, the goal pauses for you to review.</span>
    <div className="form-actions"><button type="button" className="button outlined" onClick={close}>Cancel</button><button className="button dark">Create goal</button></div>
  </form></Modal>;
}

function TriggerModal({ api, data, close, saved }: { api: Api; data: Data; close: () => void; saved: () => Promise<void> }) {
  const [agentId, setAgentId] = useState(data.agents[0]?.id ?? "");
  const options = data.connections.filter(connection => connection.enabled && connection.watchable && connection.agentIds.includes(agentId));
  const [connectionId, setConnectionId] = useState("");
  const [instructions, setInstructions] = useState("");
  const [interval, setInterval] = useState("15");
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const agent = data.agents.find(item => item.id === agentId);
  const chosen = options.some(item => item.id === connectionId) ? connectionId : options[0]?.id ?? "";
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError("");
    try { await api("/triggers", { method: "POST", body: JSON.stringify({ agentId, connectionId: chosen, instructions, intervalMinutes: Number(interval), confirmDataSharing: consent }) }); await saved(); }
    catch (e) { setError(failure(e, "Could not create trigger")); }
  }
  return <Modal title="React when something new arrives" eyebrow="TRIGGERS" close={close}><form className="form-panel" onSubmit={submit}>
    {error && <div className="notice error" role="alert">{error}</div>}
    <label>Agent<select value={agentId} onChange={e => setAgentId(e.target.value)}>{data.agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    <label>Watch<select value={chosen} onChange={e => setConnectionId(e.target.value)} disabled={!options.length}>{options.length ? options.map(item => <option key={item.id} value={item.id}>{item.name}</option>) : <option>No watchable connection is assigned to this agent</option>}</select></label>
    <span className="field-help">Mailboxes, Jira projects, folders, SharePoint and cloud storage can be watched. Assign them to the agent under Integrations.</span>
    <label>What should the agent do?<textarea required rows={3} maxLength={2000} value={instructions} onChange={e => setInstructions(e.target.value)} placeholder="e.g. Read each new customer email and draft a reply; flag complaints for the manager."/></label>
    <label>Check every (minutes)<input type="number" min={data.limits.minInterval} max={1440} required value={interval} onChange={e => setInterval(e.target.value)}/></label>
    {agent && agent.provider !== "demo" && <label className="check-row"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)}/> I confirm new items may be sent to {agent.provider}</label>}
    {agent && !agent.enabled && <div className="notice info">{agent.name} is not working on its own yet; the trigger will start once autonomy is switched on.</div>}
    <div className="form-actions"><button type="button" className="button outlined" onClick={close}>Cancel</button><button className="button dark" disabled={!chosen}>Create trigger</button></div>
  </form></Modal>;
}
