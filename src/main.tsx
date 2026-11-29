import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Security } from "./Security";
import { AuditLog } from "./AuditLog";
import { Approvals, ConnectionIcon, Integrations, toolSummary, type RunConnection } from "./Integrations";
import { Organization } from "./Organization";
import { Autonomy } from "./Autonomy";
import "./style.css";

type Agent = { id: string; name: string; description: string; role: string; monthlyBudget: number };
type Provider = { name: string; model: string; configured: boolean };
type Dashboard = {
  budget: number; spent: number; reserved: number; runs: number; unknown: number;
  trend: { day: string; cost: number; runs: number }[];
  recent: { id: string; agent_name: string; provider: string; model: string; status: string; cost: number; reserved: number; created_at: string; error: string | null; source?: string }[];
  autonomy?: { working: number; paused: number; openTasks: number; doneTasks: number; openGoals: number };
  audit: { action: string; detail: string; created_at: string }[];
  agents: { id: string; name: string; budget: number; spent: number; reserved: number }[];
};
type User = { id: number; email: string; role: "admin" | "operator" | "auditor"; active: boolean; mfa_enabled: boolean; entra_account: boolean };
type Session = { customer: string; user: User };
type Page = "overview" | "agents" | "playground" | "budgets" | "activity" | "roadmap" | "security" | "integrations" | "approvals" | "organization" | "autonomy";

async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${url}`, {
    ...options, headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed");
  return data as T;
}
const money = (value: number) => value < 0.01 && value > 0 ? `£${value.toFixed(4)}` : `£${value.toFixed(2)}`;
const date = (value: string) => new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const symbols: Record<string, React.ReactNode> = {
  overview: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
  agents: <><rect x="4" y="7" width="16" height="13" rx="4"/><path d="M12 3v4M9 13h.01M15 13h.01M9 17h6"/></>,
  playground: <><path d="M8 5v14l11-7z"/></>,
  budgets: <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 10h18M16 15h2"/></>,
  activity: <><path d="M3 12h4l3-7 4 14 3-7h4"/></>,
  roadmap: <><path d="M5 4v16M5 5h12l-2 4 2 4H5"/></>,
  security: <><path d="M12 3 4 6v5c0 5 3 8 8 10 5-2 8-5 8-10V6z"/><path d="M9 12l2 2 4-4"/></>,
  integrations: <><path d="M8 12H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4M16 12h4a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-4M8 9h8M12 12v8"/></>,
  organization: <><circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v5M5 17v-5h14v5"/></>,
  autonomy: <><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"/></>,
  approvals: <><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></>,
  arrow: <><path d="M5 12h14M14 7l5 5-5 5"/></>,
  plus: <><path d="M12 5v14M5 12h14"/></>,
  logout: <><path d="M10 4H5v16h5M14 8l4 4-4 4M8 12h10"/></>
};
function Icon({ name, size = 19 }: { name: string; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{symbols[name]}</svg>;
}
function ErrorNotice({ message }: { message: string }) { return message ? <div className="notice error" role="alert">{message}</div> : null; }
function Brand() { return <div className="brand"><div className="brand-mark"><span>✳</span></div><div><strong>agentmaster</strong><small>CONTROL PLANE</small></div></div>; }

function Login({ onLogin }: { onLogin: () => void }) {
  const [email, setEmail] = useState(""); const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState(new URLSearchParams(window.location.search).has("auth_error") ? "Microsoft sign-in failed or your account is not approved. Contact your administrator." : ""); const [loading, setLoading] = useState(false);
  const [entra, setEntra] = useState(false);
  useEffect(() => { api<{ entra: boolean }>("/auth/options").then(result => setEntra(result.entra)).catch(e => setError(e instanceof Error ? e.message : "Could not load sign-in options")); }, []);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError(""); setLoading(true);
    try { await api("/login", { method: "POST", body: JSON.stringify({ email, password, code }) }); onLogin(); }
    catch (e) { setError(e instanceof Error ? e.message : "Sign-in failed"); } finally { setLoading(false); }
  }
  return <div className="login-page"><div className="login-decoration"><Brand/><div className="login-copy"><span className="eyebrow light">YOUR AI WORKFORCE, IN ORDER</span><h1>A little more<br/><em>room to think.</em></h1><p>Bring your agents, operations, and oversight together in one considered workspace.</p><div className="login-orbit"><div>✳</div></div></div><small>BUILT FOR TEAMS THAT THINK AHEAD</small></div>
    <div className="login-main"><form onSubmit={submit} className="login-form"><div className="mobile-brand"><Brand/></div><span className="eyebrow">WELCOME BACK</span><h2>Sign in to your workspace</h2><p>Manage your agents and keep everything in view.</p><ErrorNotice message={error}/><label>Email address<input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com"/></label><label>Password<input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} placeholder="Enter your password"/></label><label>Authenticator or recovery code (if enabled)<input type="text" autoComplete="one-time-code" value={code} onChange={e => setCode(e.target.value)} placeholder="Verification code"/></label><button className="button primary wide" disabled={loading}>{loading ? "Signing in..." : "Sign in"} <Icon name="arrow" size={17}/></button>{entra && <a className="button outlined wide" href="/api/auth/entra/start">Sign in with Microsoft</a>}<div className="login-foot">A private workspace for your organization.</div></form></div></div>;
}

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [page, setPage] = useState<Page>("overview");
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [error, setError] = useState("");
  const [selectedAgent, setSelectedAgent] = useState("");
  const [editing, setEditing] = useState<Agent | "new" | null>(null);
  const refresh = useCallback(async () => {
    try {
      const [d, a, p] = await Promise.all([api<Dashboard>("/dashboard"), api<Agent[]>("/agents"), api<Provider[]>("/providers")]);
      setDashboard(d); setAgents(a); setProviders(p); setError("");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load workspace"); }
  }, []);
  useEffect(() => { api<Session>("/session").then(setSession).catch(() => setSession(null)); }, []);
  useEffect(() => { if (session) void refresh(); }, [session, refresh]);
  function runAgent(id: string) { setSelectedAgent(id); setPage("playground"); }
  if (session === undefined) return <div className="loading">Loading workspace...</div>;
  if (!session) return <Login onLogin={() => { api<Session>("/session").then(setSession).catch(e => setError(e.message)); }}/>;
  const nav: { id: Page; label: string }[] = [{ id: "overview", label: "Overview" }, { id: "agents", label: "Agents" }, ...(session.user.role === "admin" ? [{ id: "organization" as const, label: "Organization" }] : []), ...(session.user.role !== "operator" ? [{ id: "autonomy" as const, label: "Autonomy" }] : []), { id: "playground", label: "Playground" }, ...(session.user.role === "admin" ? [{ id: "integrations" as const, label: "Integrations" }] : []), { id: "approvals", label: "Approvals" }, { id: "budgets", label: "Budgets & usage" }, { id: "activity", label: "Activity log" }, { id: "security", label: "Identity & access" }, { id: "roadmap", label: "What’s next" }];
  const title: Record<Page, string> = { overview: "Overview", agents: "Your agents", organization: "Organization", autonomy: "Autonomy", playground: "Playground", integrations: "Integrations", approvals: "Approvals", budgets: "Budgets & usage", activity: "Activity log", security: "Identity & access", roadmap: "What’s next" };
  return <div className="app-shell"><aside className="sidebar"><Brand/><div className="workspace-label">WORKSPACE</div><div className="workspace"><div className="workspace-avatar">{session.customer.slice(0, 1).toUpperCase()}</div><div><strong>{session.customer}</strong><small>Private instance</small></div><span>⌄</span></div><div className="nav-label">MANAGE</div><nav>{nav.map(item => <button key={item.id} className={page === item.id ? "nav-item active" : "nav-item"} onClick={() => setPage(item.id)}><Icon name={item.id}/><span>{item.label}</span>{page === item.id && <i/>}</button>)}</nav><div className="sidebar-bottom"><div className="sidebar-note"><span className="sparkle">✳</span><strong>Build with intention.</strong><p>Start small, then grow your AI workforce at your own pace.</p></div><button className="signout" onClick={async () => { try { await api("/logout", { method: "POST" }); setSession(null); } catch (e) { setError(e instanceof Error ? e.message : "Sign out failed"); } }}><Icon name="logout" size={17}/> Sign out</button></div></aside>
    <main className="main"><header className="topbar"><div><span>WORKSPACE</span><b>/</b> {title[page]}</div><div className="top-right"><span className="environment"><i/> {session.user.role.toUpperCase()}</span><div className="user-avatar">{session.user.email[0].toUpperCase()}</div></div></header><div className="content"><ErrorNotice message={error}/>{session.user.role !== "admin" && page !== "security" && <div className="notice info">Signed in as {session.user.role}. {session.user.role === "operator" ? "You may run agents, but only administrators can change configuration." : "Your access is read-only."}</div>}{!dashboard ? <div className="loading">Loading your workspace...</div> : <>
      {page === "overview" && <Overview dashboard={dashboard} agents={agents} navigate={setPage} runAgent={runAgent} showAutonomy={session.user.role !== "operator"}/>}
      {page === "agents" && <Agents agents={agents} onEdit={value => { if (session.user.role === "admin") setEditing(value); else setError("Only administrators can change agents."); }} onRun={runAgent}/>}
      {page === "organization" && session.user.role === "admin" && <Organization api={api}/>}
      {page === "autonomy" && session.user.role !== "operator" && <Autonomy api={api} providers={providers} canEdit={session.user.role === "admin"} changed={refresh}/>}
      {page === "playground" && <Playground agents={agents} providers={providers} selected={selectedAgent} onSelected={setSelectedAgent} refresh={refresh} canRun={session.user.role !== "auditor"}/>}
      {page === "integrations" && session.user.role === "admin" && <Integrations api={api} agents={agents}/>}
      {page === "approvals" && <Approvals api={api}/>}
      {page === "budgets" && <Budgets dashboard={dashboard} agents={agents} onEdit={value => { if (session.user.role === "admin") setEditing(value); else setError("Only administrators can change budgets."); }} refresh={refresh}/>}
      {page === "activity" && <><Activity dashboard={dashboard} refresh={refresh}/>{session.user.role !== "operator" && <AuditLog api={api}/>}</>}
      {page === "security" && <Security api={api} user={session.user} refreshSession={async () => setSession(await api<Session>("/session"))} signedOut={() => { setSession(null); setDashboard(null); setPage("overview"); }}/>}
      {page === "roadmap" && <Roadmap/>}
    </>}</div></main>{editing && <AgentModal agent={editing} close={() => setEditing(null)} saved={async () => { setEditing(null); await refresh(); }}/>}</div>;
}

function Heading({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: React.ReactNode }) {
  return <div className="page-heading"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{description}</p></div>{action}</div>;
}
function Overview({ dashboard: d, agents, navigate, runAgent, showAutonomy }: { dashboard: Dashboard; agents: Agent[]; navigate: (p: Page) => void; runAgent: (id: string) => void; showAutonomy: boolean }) {
  const percent = d.budget ? Math.min(100, (d.spent + d.reserved) / d.budget * 100) : 0;
  return <><Heading eyebrow="YOUR WORKSPACE AT A GLANCE" title="Good to see you." description="Here’s what’s happening across your AI workforce." action={<button className="button dark" onClick={() => navigate("playground")}><Icon name="playground" size={16}/> Open playground</button>}/>
    <div className="hero"><div><span className="hero-tag"><span>✳</span> A LITTLE MORE POSSIBILITY</span><h2>Make room for<br/><em>meaningful work.</em></h2><p>Your agents are ready to help. Give them a task and see what you can accomplish together.</p><button className="button hero-button" onClick={() => navigate("agents")}>Meet your agents <Icon name="arrow" size={16}/></button></div><div className="hero-graphic"><div className="orb orb-one"/><div className="orb orb-two"/><div className="orb orb-three"/><div className="hero-star">✳</div><div className="floating-label"><span>✦</span><div><strong>Ideas in motion</strong><small>Made for better work</small></div></div></div></div>
    <div className="section-title"><div><span className="eyebrow">THE BIG PICTURE</span><h2>Workspace snapshot</h2></div><span className="subtle">Current month · UTC</span></div>
    <div className="stats"><div className="stat"><div className="stat-top"><span>YOUR AGENTS</span><span className="stat-icon mint"><Icon name="agents"/></span></div><strong>{agents.length.toString().padStart(2, "0")}</strong><small>Ready to work with you</small></div><div className="stat"><div className="stat-top"><span>TOTAL RUNS</span><span className="stat-icon peach"><Icon name="activity"/></span></div><strong>{d.runs.toString().padStart(2, "0")}</strong><small>Tasks this month, including demos</small></div><div className="stat"><div className="stat-top"><span>MODEL SPEND</span><span className="stat-icon lilac"><Icon name="budgets"/></span></div><strong>{money(d.spent)}</strong><small>Estimated external usage this month</small></div><div className="stat"><div className="stat-top"><span>MONTHLY BUDGET</span><span className="stat-icon yellow"><Icon name="overview"/></span></div><strong>{money(d.budget)}</strong><small>{money(d.reserved)} reserved</small><div className="progress"><div style={{ width: `${percent}%` }}/></div></div></div>
    {d.autonomy && showAutonomy && <div className="notice info autonomy-overview"><span><strong>{d.autonomy.working}</strong> agent(s) working on their own · <strong>{d.autonomy.openTasks}</strong> task(s) in the queue · <strong>{d.autonomy.doneTasks}</strong> completed · <strong>{d.autonomy.openGoals}</strong> goal(s) in progress{d.autonomy.paused ? ` · ${d.autonomy.paused} paused` : ""}</span><button className="text-button" onClick={() => navigate("autonomy")}>Open <Icon name="arrow" size={15}/></button></div>}
    <div className="split"><section className="panel"><div className="panel-head"><div><span className="eyebrow">READY WHEN YOU ARE</span><h2>Meet your agents</h2></div><button className="text-button" onClick={() => navigate("agents")}>View all <Icon name="arrow" size={15}/></button></div><div className="compact-agents">{agents.slice(0, 3).map((a, i) => <div className="compact-agent" key={a.id}><div className={`agent-avatar tone-${i % 3}`}>{["✳", "✦", "◈"][i % 3]}</div><div><strong>{a.name}</strong><small>{a.description}</small></div><button aria-label={`Run ${a.name}`} onClick={() => runAgent(a.id)}><Icon name="arrow" size={17}/></button></div>)}</div></section><section className="panel"><div className="panel-head"><div><span className="eyebrow">KEEPING YOU IN THE LOOP</span><h2>Recent activity</h2></div><button className="text-button" onClick={() => navigate("activity")}>View log <Icon name="arrow" size={15}/></button></div>{d.audit.length ? d.audit.slice(0, 4).map((a, i) => <div className="activity-item" key={i}><span className="activity-dot"/><div><strong>{a.detail}</strong><small>{date(a.created_at)}</small></div></div>) : <div className="empty">Activity will appear here as you use your workspace.</div>}</section></div></>;
}
function Agents({ agents, onEdit, onRun }: { agents: Agent[]; onEdit: (a: Agent | "new") => void; onRun: (id: string) => void }) {
  return <><Heading eyebrow="YOUR AI WORKFORCE" title="Meet your agents." description="Give each agent a role, a purpose, and room to do its best work." action={<button className="button dark" onClick={() => onEdit("new")}><Icon name="plus" size={17}/> Create agent</button>}/><div className="notice info">Agents work with the business systems an administrator assigns to them under Integrations. Actions that change data wait for the line manager’s approval. Switch on Autonomy to let an agent work on its own: standing objectives, event triggers, goals, memory and delegation.</div><div className="agent-grid">{agents.map((a, i) => <article className="agent-card" key={a.id}><div className="agent-card-top"><div className={`agent-avatar large tone-${i % 3}`}>{["✳", "✦", "◈"][i % 3]}</div><span className="pill"><i/> READY</span></div><h2>{a.name}</h2><p>{a.description}</p><div className="agent-meta"><span>MONTHLY LIMIT</span><strong>{money(a.monthlyBudget)}</strong></div><div className="agent-actions"><button className="button outlined" onClick={() => onEdit(a)}>Configure</button><button className="button soft" onClick={() => onRun(a.id)}>Try agent <Icon name="arrow" size={15}/></button></div></article>)}</div></>;
}
type RunResult = { response: string; cost: number; simulated: boolean; toolTrace?: { connection: string; tool: string; status: string; detail?: string }[]; pendingApprovals?: number };
function Playground({ agents, providers, selected, onSelected, refresh, canRun }: { agents: Agent[]; providers: Provider[]; selected: string; onSelected: (s: string) => void; refresh: () => Promise<void>; canRun: boolean }) {
  const [provider, setProvider] = useState("demo"); const [prompt, setPrompt] = useState(""); const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState(""); const [loading, setLoading] = useState(false);
  const [available, setAvailable] = useState<RunConnection[]>([]); const [chosen, setChosen] = useState<string[]>([]); const [confirmed, setConfirmed] = useState(false);
  const agentId = selected || agents[0]?.id || "";
  useEffect(() => {
    setChosen([]); setConfirmed(false); setAvailable([]);
    if (!canRun || !agentId) return;
    let current = true;
    api<RunConnection[]>(`/run-connections?agentId=${encodeURIComponent(agentId)}`).then(list => { if (current) setAvailable(list); }).catch(e => setError(e instanceof Error ? e.message : "Could not load connections"));
    return () => { current = false; };
  }, [agentId, canRun]);
  const using = available.filter(connection => chosen.includes(connection.id));
  const live = provider !== "demo";
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setError(""); setResult(null); setLoading(true);
    try { setResult(await api<RunResult>("/runs", { method: "POST", body: JSON.stringify({ agentId, provider, prompt, ...(using.length ? { connectionIds: using.map(connection => connection.id), confirmDataSharing: confirmed } : {}) }) })); }
    catch (e) { setError(e instanceof Error ? e.message : "Run failed"); }
    finally { setLoading(false); await refresh(); }
  }
  return <><Heading eyebrow="LET’S GET TO WORK" title="Try something out." description="Give an agent a task and see how it responds."/><div className="playground-grid"><form className="panel form-panel" onSubmit={submit}><div className="panel-head"><div><span className="eyebrow">NEW TASK</span><h2>Set the scene</h2></div><span className="stat-icon mint"><Icon name="playground"/></span></div><ErrorNotice message={error}/>
    <label>Choose an agent<select value={agentId} onChange={e => onSelected(e.target.value)}>{agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
    <label>Model provider<select value={provider} onChange={e => { setProvider(e.target.value); setConfirmed(false); }}>{providers.map(p => <option key={p.name} value={p.name} disabled={!p.configured}>{p.name === "demo" ? "Demo mode · no external call" : `${p.name === "ollama" ? "Ollama" : p.name} · ${p.model}${p.configured ? "" : " (not configured)"}`}</option>)}</select></label>
    {available.length > 0 && <fieldset className="agent-checks"><legend>Connections this agent may use (optional)</legend>
      {available.map(connection => <label className="check-row" key={connection.id}><input type="checkbox" checked={chosen.includes(connection.id)} onChange={e => { setConfirmed(false); setChosen(previous => e.target.checked ? [...previous, connection.id] : previous.filter(id => id !== connection.id)); }}/><ConnectionIcon id={connection.category}/><span>{connection.name}<small className="table-detail">{toolSummary(connection.tools)}</small></span></label>)}</fieldset>}
    {using.length > 0 && <div className={live ? "notice info" : "notice error"}>{live
      ? <>The agent decides which tools to call. Whatever it reads from {using.map(connection => connection.name).join(", ")} is sent to {provider} and stored with the run. <label className="check-row"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>I authorize sending this connected data to {provider}.</label></>
      : "Demo mode cannot use connections because no model is called. Choose a configured live model provider."}</div>}
    <label>What would you like help with?<textarea required maxLength={10000} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="For example: Draft a friendly response to a customer asking about our return policy." rows={7}/></label><div className="field-note">Do not enter sensitive information unless your provider and retention policies permit it.</div>
    <button className="button dark wide" disabled={loading || !agentId || !canRun || (using.length > 0 && (!confirmed || !live))}>{loading ? "Working on it..." : "Run task"} <Icon name="arrow" size={17}/></button></form>
    <section className="panel response-panel"><div className="panel-head"><div><span className="eyebrow">THE RESULT</span><h2>Agent response</h2></div><span className="stat-icon lilac">✳</span></div>{result ? <><div className="result-label">{result.simulated ? "SIMULATED · NO MODEL CALLED" : `LIVE MODEL · ESTIMATED ${money(result.cost)}`}</div>
      {!!result.pendingApprovals && <div className="notice info">{result.pendingApprovals} action(s) are waiting in Approvals and have not been performed.</div>}
      <div className="response-text">{result.response}</div>
      {!!result.toolTrace?.length && <div className="tool-trace"><span className="eyebrow">TOOL ACTIVITY</span>{result.toolTrace.map((entry, index) => <div className="tool-trace-item" key={index}><span className={`status ${entry.status === "failed" ? "failed" : ""}`}>{entry.status === "queued" ? "awaiting approval" : entry.status}</span><span><strong>{entry.tool}</strong> · {entry.connection}{entry.detail && entry.status === "failed" ? ` — ${entry.detail}` : ""}</span></div>)}</div>}
    </> : <div className="response-empty"><div>✳</div><h3>A little space for ideas.</h3><p>Your agent’s response will appear here. Start with a task on the left.</p></div>}</section></div></>;
}
function Budgets({ dashboard: d, agents, onEdit, refresh }: { dashboard: Dashboard; agents: Agent[]; onEdit: (a: Agent) => void; refresh: () => Promise<void> }) {
  const [budget, setBudget] = useState(String(d.budget)); const [error, setError] = useState(""); const [success, setSuccess] = useState("");
  async function save(e: React.FormEvent) { e.preventDefault(); setError(""); setSuccess(""); try { await api("/budget", { method: "PUT", body: JSON.stringify({ monthlyBudget: Number(budget) }) }); await refresh(); setSuccess("Budget updated."); } catch (e) { setError(e instanceof Error ? e.message : "Could not update budget"); } }
  const max = Math.max(...d.trend.map(t => t.cost), 0.000001);
  return <><Heading eyebrow="KEEP SPENDING IN SIGHT" title="Budgets & usage." description="See where your model usage is going and set limits that work for you."/><div className="notice info">Amounts are estimates in GBP (£), not provider invoices. Reservations are conservative estimates, not guaranteed spending caps. Demo runs cost £0.</div><div className="stats three"><div className="stat"><div className="stat-top"><span>ESTIMATED SPEND</span><span className="stat-icon mint"><Icon name="budgets"/></span></div><strong>{money(d.spent)}</strong><small>This month · UTC</small></div><div className="stat"><div className="stat-top"><span>RESERVED</span><span className="stat-icon peach"><Icon name="activity"/></span></div><strong>{money(d.reserved)}</strong><small>Includes uncertain charges</small></div><div className="stat"><div className="stat-top"><span>REMAINING</span><span className="stat-icon lilac"><Icon name="overview"/></span></div><strong>{money(Math.max(0, d.budget - d.spent - d.reserved))}</strong><small>Of {money(d.budget)} monthly budget</small></div></div><div className="split budget-split"><section className="panel"><div className="panel-head"><div><span className="eyebrow">A CLOSER LOOK</span><h2>Usage trend</h2></div><span className="subtle">Last 14 days · UTC</span></div>{d.trend.length ? <div className="chart">{d.trend.map(t => <div className="bar-col" key={t.day} title={`${t.day}: ${money(t.cost)}, ${t.runs} runs`}><div className="bar-value">{money(t.cost)}</div><div className="bar" style={{ height: `${Math.max(4, t.cost / max * 145)}px` }}/><small>{t.day.slice(5)}</small></div>)}</div> : <div className="empty">Run a task to start your usage trend.</div>}</section><form className="panel form-panel" onSubmit={save}><div className="panel-head"><div><span className="eyebrow">SPENDING GUARDRAIL</span><h2>Monthly budget</h2></div></div><p className="form-description">New live runs are blocked when their estimated reservation exceeds the available customer or agent budget.</p><ErrorNotice message={error}/>{success && <div className="notice success">{success}</div>}<label>Customer limit (£ GBP)<input type="number" min="0" max="1000000" step="0.01" value={budget} required onChange={e => setBudget(e.target.value)}/></label><button className="button dark">Save budget</button></form></div><section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">BY AGENT</span><h2>Agent budgets</h2></div></div><div className="table-wrap"><table><thead><tr><th>AGENT</th><th>MONTHLY LIMIT</th><th>ESTIMATED SPEND</th><th>RESERVED</th><th/></tr></thead><tbody>{d.agents.map(a => <tr key={a.id}><td><strong>{a.name}</strong></td><td>{money(a.budget)}</td><td>{money(a.spent)}</td><td>{money(a.reserved)}</td><td><button className="text-button" onClick={() => { const found = agents.find(item => item.id === a.id); if (found) onEdit(found); }}>Edit</button></td></tr>)}</tbody></table></div></section></>;
}
function Activity({ dashboard: d, refresh }: { dashboard: Dashboard; refresh: () => Promise<void> }) {
  const [error, setError] = useState("");
  async function reconcile(id: string) {
    const raw = window.prompt("Enter the confirmed provider charge in GBP (e.g. 0.12). Use 0 only if you have verified no charge.");
    if (raw === null) return;
    if (!raw.trim() || !Number.isFinite(Number(raw)) || Number(raw) < 0) { setError("Enter a valid non-negative charge."); return; }
    try { await api(`/runs/${id}/reconcile`, { method: "POST", body: JSON.stringify({ cost: Number(raw) }) }); setError(""); await refresh(); } catch (e) { setError(e instanceof Error ? e.message : "Reconciliation failed"); }
  }
  return <><Heading eyebrow="A CLEAR RECORD" title="Activity log." description="Review recent runs and administrative changes in your workspace."/><ErrorNotice message={error}/>{d.unknown > 0 && <div className="notice error">{d.unknown} run(s) have an unknown provider charge. Verify the provider bill, then reconcile the run to release its reservation.</div>}<section className="panel"><div className="panel-head"><div><span className="eyebrow">LATEST TASKS</span><h2>Recent runs</h2></div></div><div className="table-wrap"><table><thead><tr><th>AGENT / RUN ID</th><th>STARTED BY</th><th>PROVIDER / MODEL</th><th>STATUS</th><th>EST. COST</th><th>WHEN</th><th/></tr></thead><tbody>{d.recent.map(r => <tr key={r.id}><td><strong>{r.agent_name}</strong><small className="table-detail">{r.id}</small></td><td>{runSource(r.source)}</td><td>{r.provider}<small className="table-detail">{r.model}</small></td><td><span className={`status ${r.status}`}>{r.status}</span>{r.error && <small className="table-error">{r.error}</small>}</td><td>{money(r.cost)}</td><td>{date(r.created_at)}</td><td>{r.status === "unknown" && <button className="text-button" onClick={() => reconcile(r.id)}>Reconcile</button>}</td></tr>)}</tbody></table>{!d.recent.length && <div className="empty">No runs yet. Your first task is just a click away.</div>}</div></section><section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">WORKSPACE HISTORY</span><h2>Audit events</h2></div><span className="subtle">Most recent 12</span></div>{d.audit.map((a, i) => <div className="activity-item" key={i}><span className="activity-dot"/><div><strong>{a.detail}</strong><small>{a.action} · {date(a.created_at)}</small></div></div>)}</section></>;
}
const runSource = (source?: string) => ({ schedule: "Schedule", trigger: "Event trigger", followup: "Follow-up", delegation: "Another agent", goal: "Goal" } as Record<string, string>)[source ?? ""] ?? "A person";
const roadmap = [
  ["01", "Identity & access", "Enterprise SSO, mandatory MFA, agent identities, resource-level permissions, and delegated access."],
  ["02", "Deeper integrations", "Delegated user access, OAuth sign-in for MCP servers, Office and PDF reading, native CRM and accounting connectors, and delegated user access for autonomous work."],
  ["03", "Models & governance", "Bedrock, Vertex AI, Azure, Ollama, model policies, quality evaluations, and approval workflows."],
  ["04", "Deployment & operations", "Automated customer onboarding, ECS, EKS, GKE, durable workflows, backup, and recovery."],
  ["05", "Reporting & finance", "Provider reconciliation, forecasts, team budgets, alerts, exports, and SIEM integration."]
];
function Roadmap() { return <><Heading eyebrow="BUILT TO GROW" title="The road ahead." description="The building blocks we plan to add as the platform evolves."/><div className="notice info">These are planned capabilities, not currently available. See the project roadmap for implementation details and dependencies.</div><div className="roadmap">{roadmap.map(([n, title, description]) => <div className="roadmap-item" key={n}><span>{n}</span><div><h2>{title}</h2><p>{description}</p></div><span className="planned">PLANNED</span></div>)}</div></>; }

function AgentModal({ agent, close, saved }: { agent: Agent | "new"; close: () => void; saved: () => Promise<void> }) {
  const [name, setName] = useState(agent === "new" ? "" : agent.name); const [description, setDescription] = useState(agent === "new" ? "" : agent.description);
  const [role, setRole] = useState(agent === "new" ? "" : agent.role); const [budget, setBudget] = useState(agent === "new" ? "20" : String(agent.monthlyBudget));
  const [error, setError] = useState(""); const [loading, setLoading] = useState(false);
  async function submit(e: React.FormEvent) { e.preventDefault(); setLoading(true); setError(""); try { await api(agent === "new" ? "/agents" : `/agents/${agent.id}`, { method: agent === "new" ? "POST" : "PUT", body: JSON.stringify({ name, description, role, monthlyBudget: Number(budget) }) }); await saved(); } catch (e) { setError(e instanceof Error ? e.message : "Could not save agent"); } finally { setLoading(false); } }
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}><form className="modal" onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="modal-title"><div className="modal-head"><div><span className="eyebrow">YOUR AI WORKFORCE</span><h2 id="modal-title">{agent === "new" ? "Create an agent" : "Configure agent"}</h2></div><button type="button" className="close" onClick={close} aria-label="Close">×</button></div><ErrorNotice message={error}/><label>Agent name<input required maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Operations Assistant"/></label><label>Short description<input required maxLength={300} value={description} onChange={e => setDescription(e.target.value)} placeholder="What does this agent help with?"/></label><label>Role and instructions<textarea required maxLength={4000} rows={5} value={role} onChange={e => setRole(e.target.value)} placeholder="Describe the agent's role, responsibilities, and how it should respond."/></label><label>Monthly model budget (£ GBP)<input type="number" min="0" max="1000000" step="0.01" required value={budget} onChange={e => setBudget(e.target.value)}/></label><div className="modal-actions"><button type="button" className="button outlined" onClick={close}>Cancel</button><button disabled={loading} className="button dark">{loading ? "Saving..." : "Save agent"}</button></div></form></div>;
}

createRoot(document.getElementById("root")!).render(<App/>);
