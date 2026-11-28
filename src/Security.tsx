import React, { useEffect, useState } from "react";

type User = { id: number; email: string; role: "admin" | "operator" | "auditor"; active: boolean; mfa_enabled: boolean; entra_account: boolean; entra_oid?: string | null };
type RequestApi = <T>(url: string, options?: RequestInit) => Promise<T>;

export function Security({ api, user, refreshSession, signedOut }: { api: RequestApi; user: User; refreshSession: () => Promise<void>; signedOut: () => void }) {
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [password, setPassword] = useState("");
  const [enrollment, setEnrollment] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState<string[]>([]);
  const [email, setEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [replacementPassword, setReplacementPassword] = useState("");
  const [passwordCode, setPasswordCode] = useState("");
  const [role, setRole] = useState<User["role"]>("operator");
  const [entraEnabled, setEntraEnabled] = useState(false);
  const [entraEmail, setEntraEmail] = useState("");
  const [objectId, setObjectId] = useState("");
  const [entraRole, setEntraRole] = useState<User["role"]>("operator");
  const [busy, setBusy] = useState(false);

  async function loadUsers() {
    if (user.role === "admin") setUsers(await api<User[]>("/users"));
  }
  useEffect(() => { loadUsers().catch(e => setError(e instanceof Error ? e.message : "Could not load accounts")); }, [user.role]);
  useEffect(() => { api<{ entra: boolean }>("/auth/options").then(result => setEntraEnabled(result.entra)).catch(e => setError(e instanceof Error ? e.message : "Could not load sign-in options")); }, []);
  async function start(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      setEnrollment(await api("/mfa/setup", { method: "POST", body: JSON.stringify({ password }) }));
      setPassword("");
    } catch (e) { setError(e instanceof Error ? e.message : "MFA setup failed"); }
    finally { setBusy(false); }
  }
  async function confirm(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      const result = await api<{ recoveryCodes: string[] }>("/mfa/confirm", { method: "POST", body: JSON.stringify({ code }) });
      setRecovery(result.recoveryCodes); setEnrollment(null); setCode("");
      await refreshSession(); await loadUsers();
    } catch (e) { setError(e instanceof Error ? e.message : "MFA confirmation failed"); }
    finally { setBusy(false); }
  }
  async function create(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      await api("/users", { method: "POST", body: JSON.stringify({ email, password: newPassword, role }) });
      setEmail(""); setNewPassword(""); setMessage("Account created. Deliver its password securely and ask the user to enroll MFA.");
      await loadUsers();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create account"); }
    finally { setBusy(false); }
  }
  async function update(account: User, changes: { role: User["role"]; active: boolean }) {
    setBusy(true); setError(""); setMessage("");
    try {
      await api(`/users/${account.id}`, { method: "PUT", body: JSON.stringify(changes) });
      setMessage("Account updated and its existing sessions revoked."); await loadUsers();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update account"); }
    finally { setBusy(false); }
  }
  async function createEntra(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      await api("/users/entra", { method: "POST", body: JSON.stringify({ email: entraEmail, objectId, role: entraRole }) });
      setEntraEmail(""); setObjectId(""); setMessage("Microsoft account approved. Its owner can now sign in."); await loadUsers();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not approve account"); }
    finally { setBusy(false); }
  }
  async function changePassword(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      await api("/account/password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword: replacementPassword, code: passwordCode }) });
      signedOut();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not change password"); }
    finally { setBusy(false); }
  }
  return <div>
    <div className="page-heading"><div><span className="eyebrow">YOUR WORKSPACE SECURITY</span><h1>Identity & access.</h1><p>Manage local accounts and protect your own sign-in.</p></div></div>
    {error && <div className="notice error" role="alert">{error}</div>}
    {message && <div className="notice success" role="status">{message}</div>}
    <div className="notice info">Local MFA is optional. Microsoft accounts use the organization's Entra MFA policies. Agent-specific permissions are not yet available.</div>
    {recovery.length > 0 && <section className="panel spaced"><h2>Save your recovery codes now</h2><p className="form-description">Each code works once. Store them securely; they cannot be shown again. Losing both your authenticator and codes requires operator-assisted recovery.</p><div className="recovery-codes">{recovery.map(item => <code key={item}>{item}</code>)}</div><button className="button outlined" onClick={() => setRecovery([])}>I have saved these codes</button></section>}
    {!user.entra_account && <section className="panel spaced form-panel"><div className="panel-head"><div><span className="eyebrow">YOUR ACCOUNT · {user.email}</span><h2>Authenticator app</h2></div><span className="pill">{user.mfa_enabled ? "MFA ENABLED" : "MFA NOT ENABLED"}</span></div>
      {user.mfa_enabled ? <p className="form-description">Your account requires an authenticator code or an unused recovery code when signing in.</p> : enrollment ? <form onSubmit={confirm}><p className="form-description">Add an account manually in your authenticator app with this secret. Setup expires after 10 minutes.</p><div className="mfa-secret">{enrollment.secret}</div><label>Six-digit verification code<input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" required value={code} onChange={e => setCode(e.target.value)}/></label><button className="button dark" disabled={busy}>Confirm and enable MFA</button> <button className="button outlined" type="button" onClick={() => setEnrollment(null)}>Cancel</button></form> : <form onSubmit={start}><p className="form-description">Re-enter your password to set up a time-based authenticator. Save the recovery codes when prompted.</p><label>Current password<input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)}/></label><button className="button dark" disabled={busy}>Set up MFA</button></form>}
    </section>}
    {!user.entra_account && <section className="panel spaced form-panel"><div className="panel-head"><div><span className="eyebrow">YOUR ACCOUNT</span><h2>Change password</h2></div></div><p className="form-description">Changing your password signs you out on all devices. If MFA is enabled, use a fresh authenticator code or an unused recovery code.</p><form onSubmit={changePassword}><label>Current password<input type="password" autoComplete="current-password" maxLength={1024} required value={currentPassword} onChange={e => setCurrentPassword(e.target.value)}/></label><label>New password<input type="password" autoComplete="new-password" minLength={14} maxLength={1024} required value={replacementPassword} onChange={e => setReplacementPassword(e.target.value)}/></label>{user.mfa_enabled && <label>Authenticator or recovery code<input autoComplete="one-time-code" required value={passwordCode} onChange={e => setPasswordCode(e.target.value)}/></label>}<button className="button dark" disabled={busy}>Change password and sign out</button></form></section>}
    {user.role === "admin" && <><section className="panel spaced form-panel"><div className="panel-head"><div><span className="eyebrow">LOCAL ACCOUNTS</span><h2>Add a user</h2></div></div><p className="form-description">Administrators manage the workspace and accounts. Operators can run agents. Auditors have read-only access. All roles can view workspace data and manage their own MFA.</p><form onSubmit={create}><label>Email<input type="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)}/></label><label>Initial password<input type="password" autoComplete="new-password" minLength={14} maxLength={1024} required value={newPassword} onChange={e => setNewPassword(e.target.value)}/></label><label>Role<select value={role} onChange={e => setRole(e.target.value as User["role"])}><option value="admin">Administrator</option><option value="operator">Operator</option><option value="auditor">Auditor</option></select></label><button className="button dark" disabled={busy}>Create account</button></form></section>
      {entraEnabled && <section className="panel spaced form-panel"><div className="panel-head"><div><span className="eyebrow">MICROSOFT ENTRA ID</span><h2>Approve an account</h2></div></div><p className="form-description">Copy the user's object ID from your configured Entra tenant. Email is only a display label; access is bound to the object ID, not the email address. This creates a separate account.</p><form onSubmit={createEntra}><label>Email<input type="email" required maxLength={254} value={entraEmail} onChange={e => setEntraEmail(e.target.value)}/></label><label>Entra object ID<input required value={objectId} onChange={e => setObjectId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000"/></label><label>Role<select value={entraRole} onChange={e => setEntraRole(e.target.value as User["role"])}><option value="admin">Administrator</option><option value="operator">Operator</option><option value="auditor">Auditor</option></select></label><button className="button dark" disabled={busy}>Approve account</button></form></section>}
      <section className="panel spaced"><div className="panel-head"><div><span className="eyebrow">WORKSPACE ACCOUNTS</span><h2>Workspace users</h2></div></div><div className="table-wrap"><table><thead><tr><th>EMAIL</th><th>ROLE</th><th>MFA</th><th>STATUS</th><th/></tr></thead><tbody>{users.map(account => <tr key={account.id}><td>{account.email}{account.id === user.id && " (you)"}<small className="table-detail">{account.entra_oid ? `Entra: ${account.entra_oid}` : "Local"}</small></td><td><select aria-label={`Role for ${account.email}`} disabled={busy || account.id === user.id} value={account.role} onChange={e => update(account, { role: e.target.value as User["role"], active: account.active })}><option value="admin">Administrator</option><option value="operator">Operator</option><option value="auditor">Auditor</option></select></td><td>{account.entra_oid ? "Entra policy" : account.mfa_enabled ? "Enabled" : "Not enabled"}</td><td>{account.active ? "Active" : "Disabled"}</td><td>{account.id !== user.id && <button className="text-button" disabled={busy} onClick={() => update(account, { role: account.role, active: !account.active })}>{account.active ? "Disable" : "Enable"}</button>}</td></tr>)}</tbody></table></div></section></>}
  </div>;
}
