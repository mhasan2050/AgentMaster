import express, { type NextFunction, type Request, type Response } from "express";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { loadConfig } from "./config.js";
import { audit, initialize, makePool, passwordHash } from "./db.js";
import { createRecoveryCodes, createTotp, decryptSecret, encryptSecret, isRole, recoveryHash, verifyPassword, verifyTotp } from "./identity.js";
import { usdToMicros } from "./money.js";
import { createEntraClient } from "./entra.js";
import * as oidc from "openid-client";
import { auditFilters, recordAudit } from "./audit.js";
import { integrationRoutes, migrateLegacyMailboxes } from "./integrations.js";
import { executeRun } from "./engine.js";
import { autonomyRoutes, startAutonomy } from "./autonomy.js";
import { organizationRoutes } from "./organization.js";

const config = loadConfig();
const entra = config.entra ? createEntraClient(config.entra) : null;
const pool = makePool(config.databaseUrl);
await initialize(pool, config.adminEmail, config.adminPassword);
await migrateLegacyMailboxes(pool, config.sessionSecret);
const app = express();
app.disable("x-powered-by");
if (config.trustProxy) app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));
app.use((_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  });
  next();
});
app.use("/api", (req, res, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.get("origin") !== config.publicOrigin) {
    res.status(403).json({ error: "Request origin is not allowed" }); return;
  }
  next();
});

const sessionHash = (token: string) => createHmac("sha256", config.sessionSecret).update(token).digest("hex");
const cookieOptions = { httpOnly: true, secure: config.secure, sameSite: "strict" as const, path: "/" };
function tokenFrom(req: Request): string | undefined {
  return req.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("session="))?.slice(8);
}
async function authenticated(req: Request, res: Response, next: NextFunction) {
  const token = tokenFrom(req);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) { res.status(401).json({ error: "Please sign in" }); return; }
  const result = await pool.query(`SELECT a.id, a.email, a.role, a.mfa_secret IS NOT NULL AS mfa_enabled, a.entra_oid IS NOT NULL AS entra_account
    FROM sessions s JOIN admins a ON a.id=s.admin_id
    WHERE s.token_hash = $1 AND s.expires_at > now() AND a.active`, [sessionHash(token)]);
  if (!result.rowCount) { res.status(401).json({ error: "Session expired. Please sign in again." }); return; }
  res.locals.user = result.rows[0];
  next();
}

const loginAttempts = new Map<string, { count: number; until: number }>();
const dummyHash = passwordHash(randomBytes(32).toString("hex"));
app.post("/api/login", async (req, res) => {
  const key = req.ip ?? "unknown";
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (entry && entry.until > now && entry.count >= 8) { res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." }); return; }
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (password.length > 1024) { res.status(400).json({ error: "Invalid credentials" }); return; }
  const client = await pool.connect();
  let success = false;
  const token = randomBytes(32).toString("hex");
  try {
    await client.query("BEGIN");
    const result = await client.query("SELECT * FROM admins WHERE lower(email)=$1 FOR UPDATE", [email]);
    const admin = result.rows[0];
    const validPassword = verifyPassword(password, admin?.password_hash ?? dummyHash);
    if (admin?.active && !admin.entra_oid && validPassword) {
      let validMfa = !admin.mfa_secret;
      if (admin.mfa_secret) {
        const code = typeof req.body?.code === "string" ? req.body.code : "";
        const step = verifyTotp(decryptSecret(admin.mfa_secret, config.sessionSecret), code);
        if (step !== null && (admin.mfa_last_step === null || step > Number(admin.mfa_last_step))) {
          await client.query("UPDATE admins SET mfa_last_step=$2 WHERE id=$1", [admin.id, step]);
          validMfa = true;
        } else if (/^[a-f0-9]{20}$/i.test(code)) {
          const used = await client.query("DELETE FROM mfa_recovery_codes WHERE admin_id=$1 AND code_hash=$2 RETURNING code_hash", [admin.id, recoveryHash(code, config.sessionSecret)]);
          validMfa = !!used.rowCount;
        }
      }
      if (validMfa) {
        await client.query("DELETE FROM sessions WHERE expires_at <= now()");
        await client.query("INSERT INTO sessions(token_hash, admin_id, expires_at) VALUES ($1, $2, now() + interval '12 hours')", [sessionHash(token), admin.id]);
        await recordAudit(client, "login.success", "Local user signed in", admin, { type: "user", id: String(admin.id) });
        success = true;
      }
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  if (!success) {
    const current = entry && entry.until > now ? entry : { count: 0, until: now + 15 * 60_000 };
    current.count++;
    loginAttempts.set(key, current);
    await audit(pool, "login.failed", "Administrator login failed");
    res.status(401).json({ error: "Invalid credentials or verification code" }); return;
  }
  loginAttempts.delete(key);
  res.cookie("session", token, { ...cookieOptions, maxAge: 12 * 60 * 60_000 });
  res.json({ ok: true });
});
app.get("/api/auth/options", (_req, res) => res.json({ entra: !!entra }));
app.get("/api/auth/entra/start", async (_req, res) => {
  if (!entra) { res.status(404).json({ error: "Microsoft sign-in is not configured" }); return; }
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const verifier = oidc.randomPKCECodeVerifier();
  const browser = randomBytes(32).toString("hex");
  const url = await entra.authorizationUrl(state, nonce, verifier);
  await pool.query("DELETE FROM oidc_transactions WHERE expires_at <= now()");
  await pool.query(`INSERT INTO oidc_transactions(state_hash,browser_hash,nonce,verifier,expires_at)
    VALUES ($1,$2,$3,$4,now()+interval '10 minutes')`, [sessionHash(state), sessionHash(browser), nonce, encryptSecret(verifier, config.sessionSecret)]);
  res.cookie("oidc_browser", browser, { ...cookieOptions, sameSite: "lax", maxAge: 10 * 60_000 });
  res.redirect(302, url.href);
});
app.get("/api/auth/entra/callback", async (req, res) => {
  res.clearCookie("oidc_browser", { ...cookieOptions, sameSite: "lax" });
  if (!entra) { res.status(404).json({ error: "Microsoft sign-in is not configured" }); return; }
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const browser = req.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("oidc_browser="))?.slice(13) ?? "";
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(state) || !/^[a-f0-9]{64}$/.test(browser)) {
    await audit(pool, "entra.login.failed", "Microsoft sign-in transaction missing or invalid");
    res.redirect(303, "/?auth_error=1"); return;
  }
  const transaction = await pool.query(`DELETE FROM oidc_transactions
    WHERE state_hash=$1 AND browser_hash=$2 AND expires_at > now() RETURNING nonce,verifier`,
  [sessionHash(state), sessionHash(browser)]);
  if (!transaction.rowCount) {
    await audit(pool, "entra.login.failed", "Microsoft sign-in transaction expired or mismatched");
    res.redirect(303, "/?auth_error=1"); return;
  }
  try {
    const url = new URL(config.publicOrigin + req.originalUrl);
    const oid = await entra.authenticate(url, state, transaction.rows[0].nonce, decryptSecret(transaction.rows[0].verifier, config.sessionSecret));
    const client = await pool.connect();
    const token = randomBytes(32).toString("hex");
    try {
      await client.query("BEGIN");
      const account = await client.query("SELECT id,email FROM admins WHERE entra_oid=$1 AND entra_tenant=$2 AND active FOR UPDATE", [oid, config.entra!.tenant]);
      if (!account.rowCount) {
        await client.query("INSERT INTO audit_events(action,detail) VALUES ('entra.login.denied',$1)", [`Unapproved or disabled Entra account ${oid}`]);
        await client.query("COMMIT");
        res.redirect(303, "/?auth_error=1"); return;
      }
      await client.query("INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES ($1,$2,now()+interval '12 hours')", [sessionHash(token), account.rows[0].id]);
      await recordAudit(client, "entra.login.success", "User signed in with Microsoft", account.rows[0], { type: "user", id: String(account.rows[0].id) });
      await client.query("COMMIT");
      res.cookie("session", token, { ...cookieOptions, maxAge: 12 * 60 * 60_000 });
      res.redirect(303, "/");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  } catch (error) {
    console.error("Microsoft sign-in failed", error);
    await audit(pool, "entra.login.failed", "Microsoft sign-in validation failed");
    res.redirect(303, "/?auth_error=1");
  }
});
app.post("/api/logout", authenticated, async (req, res) => {
  const token = tokenFrom(req);
  if (token) await pool.query("DELETE FROM sessions WHERE token_hash = $1", [sessionHash(token)]);
  await recordAudit(pool, "logout", "User signed out", res.locals.user, { type: "user", id: String(res.locals.user.id) });
  res.clearCookie("session", cookieOptions).json({ ok: true });
});
app.get("/api/session", authenticated, (_req, res) => res.json({ customer: config.customerName, user: res.locals.user }));
app.use("/api", authenticated);

const mfaAttempts = new Map<number, { count: number; until: number }>();
const limitAccountAttempts = (_req: Request, res: Response, next: NextFunction) => {
  const now = Date.now();
  const id = Number(res.locals.user.id);
  const existing = mfaAttempts.get(id);
  const current = existing && existing.until > now ? existing : { count: 0, until: now + 15 * 60_000 };
  if (current.count >= 8) { res.status(429).json({ error: "Too many security operation attempts. Try again in 15 minutes." }); return; }
  current.count++;
  mfaAttempts.set(id, current);
  next();
};
app.use("/api/mfa", limitAccountAttempts);
app.use("/api/account", limitAccountAttempts);
app.post("/api/account/password", async (req, res) => {
  const { currentPassword, newPassword, code } = req.body ?? {};
  if (typeof currentPassword !== "string" || currentPassword.length > 1024 ||
      typeof newPassword !== "string" || newPassword.length < 14 || newPassword.length > 1024) {
    res.status(400).json({ error: "Provide your current password and a new password of 14–1024 characters" }); return;
  }
  if (currentPassword === newPassword) { res.status(400).json({ error: "The new password must be different" }); return; }
  const user = res.locals.user;
  if (user.entra_account) { res.status(400).json({ error: "Microsoft account passwords are managed by your organization" }); return; }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query("SELECT password_hash,mfa_secret,mfa_last_step FROM admins WHERE id=$1 AND active AND entra_oid IS NULL FOR UPDATE", [user.id]);
    const account = result.rows[0];
    let valid = !!account && verifyPassword(currentPassword, account.password_hash);
    if (valid && account.mfa_secret) {
      const step = verifyTotp(decryptSecret(account.mfa_secret, config.sessionSecret), code);
      if (step !== null && (account.mfa_last_step === null || step > Number(account.mfa_last_step))) {
        await client.query("UPDATE admins SET mfa_last_step=$2 WHERE id=$1", [user.id, step]);
      } else if (typeof code === "string" && /^[a-f0-9]{20}$/i.test(code)) {
        const used = await client.query("DELETE FROM mfa_recovery_codes WHERE admin_id=$1 AND code_hash=$2 RETURNING code_hash", [user.id, recoveryHash(code, config.sessionSecret)]);
        valid = !!used.rowCount;
      } else valid = false;
    }
    if (!valid) {
      await recordAudit(client, "password.change.failed", "Password change authentication failed", user, { type: "user", id: String(user.id) });
      await client.query("COMMIT");
      res.status(401).json({ error: "Invalid password or verification code" }); return;
    }
    await client.query("UPDATE admins SET password_hash=$2 WHERE id=$1", [user.id, passwordHash(newPassword)]);
    await client.query("DELETE FROM sessions WHERE admin_id=$1", [user.id]);
    await recordAudit(client, "password.changed", "Local password changed and sessions revoked", user, { type: "user", id: String(user.id) });
    await client.query("COMMIT");
    res.clearCookie("session", cookieOptions).json({ ok: true });
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});
app.post("/api/mfa/setup", async (req, res) => {
  const user = res.locals.user;
  if (user.entra_account) { res.status(400).json({ error: "Microsoft accounts use their organization's MFA policy" }); return; }
  if (user.mfa_enabled) { res.status(409).json({ error: "MFA is already enabled" }); return; }
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (password.length > 1024) { res.status(400).json({ error: "Invalid password" }); return; }
  const found = await pool.query("SELECT password_hash FROM admins WHERE id=$1 AND active", [user.id]);
  if (!found.rowCount || !verifyPassword(password, found.rows[0].password_hash)) {
    await recordAudit(pool, "mfa.setup.failed", "MFA reauthentication failed", user, { type: "user", id: String(user.id) });
    res.status(401).json({ error: "Invalid password" }); return;
  }
  const totp = createTotp(user.email);
  const secret = totp.secret.base32;
  await pool.query(`INSERT INTO mfa_enrollments(admin_id,secret,expires_at) VALUES ($1,$2,now()+interval '10 minutes')
    ON CONFLICT(admin_id) DO UPDATE SET secret=EXCLUDED.secret,expires_at=EXCLUDED.expires_at`,
  [user.id, encryptSecret(secret, config.sessionSecret)]);
  await recordAudit(pool, "mfa.setup.started", "MFA enrollment started", user, { type: "user", id: String(user.id) });
  res.json({ secret, uri: totp.toString() });
});
app.post("/api/mfa/confirm", async (req, res) => {
  const user = res.locals.user;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const account = await client.query("SELECT mfa_secret FROM admins WHERE id=$1 AND active FOR UPDATE", [user.id]);
    const pending = await client.query("SELECT secret FROM mfa_enrollments WHERE admin_id=$1 AND expires_at > now() FOR UPDATE", [user.id]);
    if (!account.rowCount || account.rows[0].mfa_secret || !pending.rowCount) {
      await client.query("ROLLBACK"); res.status(409).json({ error: "MFA setup expired or is already complete" }); return;
    }
    const step = verifyTotp(decryptSecret(pending.rows[0].secret, config.sessionSecret), req.body?.code);
    if (step === null) {
      await client.query("ROLLBACK"); res.status(400).json({ error: "Invalid verification code" }); return;
    }
    const codes = createRecoveryCodes();
    await client.query("UPDATE admins SET mfa_secret=$2,mfa_last_step=$3 WHERE id=$1", [user.id, pending.rows[0].secret, step]);
    for (const code of codes) await client.query("INSERT INTO mfa_recovery_codes(admin_id,code_hash) VALUES ($1,$2)", [user.id, recoveryHash(code, config.sessionSecret)]);
    await client.query("DELETE FROM mfa_enrollments WHERE admin_id=$1", [user.id]);
    await client.query("DELETE FROM sessions WHERE admin_id=$1 AND token_hash<>$2", [user.id, sessionHash(tokenFrom(req)!)]);
    await recordAudit(client, "mfa.enabled", "MFA enabled", user, { type: "user", id: String(user.id) });
    await client.query("COMMIT");
    res.json({ recoveryCodes: codes });
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});

app.use("/api", (req, res, next) => {
  const role = res.locals.user.role;
  if (req.method === "GET" || role === "admin" || (role === "operator" && req.method === "POST" && (req.path === "/runs" || /^\/approvals\/[0-9a-f-]+\/(?:approve|reject)$/i.test(req.path)))) {
    next(); return;
  }
  res.status(403).json({ error: "Your role does not permit this action" });
});

app.get("/api/users", async (_req, res) => {
  if (res.locals.user.role !== "admin") { res.status(403).json({ error: "Administrator access required" }); return; }
  const result = await pool.query("SELECT id,email,role,active,mfa_secret IS NOT NULL AS mfa_enabled,entra_oid FROM admins ORDER BY id");
  res.json(result.rows);
});
app.post("/api/users/entra", async (req, res) => {
  if (!entra) { res.status(400).json({ error: "Microsoft sign-in is not configured" }); return; }
  const { email, objectId, role } = req.body ?? {};
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      typeof objectId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectId) || !isRole(role)) {
    res.status(400).json({ error: "Provide a valid email, Entra object ID and role" }); return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`INSERT INTO admins(email,password_hash,role,entra_oid,entra_tenant)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id,email,role,active,entra_oid`,
    [email.trim().toLowerCase(), passwordHash(randomBytes(32).toString("hex")), role, objectId.toLowerCase(), config.entra!.tenant]);
    if (!result.rowCount) { await client.query("ROLLBACK"); res.status(409).json({ error: "Email or Entra object ID is already in use" }); return; }
    await recordAudit(client, "entra.user.created", `Approved Entra account as ${role}`, res.locals.user, { type: "user", id: String(result.rows[0].id) });
    await client.query("COMMIT");
    res.status(201).json(result.rows[0]);
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});
app.post("/api/users", async (req, res) => {
  const { email, password, role } = req.body ?? {};
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      typeof password !== "string" || password.length < 14 || password.length > 1024 || !isRole(role)) {
    res.status(400).json({ error: "Provide a valid email, role, and password of 14–1024 characters" }); return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query("INSERT INTO admins(email,password_hash,role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id,email,role,active", [email.trim().toLowerCase(), passwordHash(password), role]);
    if (!result.rowCount) { await client.query("ROLLBACK"); res.status(409).json({ error: "Account already exists" }); return; }
    await recordAudit(client, "user.created", `Created ${result.rows[0].email} as ${role}`, res.locals.user, { type: "user", id: String(result.rows[0].id) });
    await client.query("COMMIT");
    res.status(201).json(result.rows[0]);
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});
app.put("/api/users/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { role, active } = req.body ?? {};
  if (!Number.isSafeInteger(id) || id < 1 || !isRole(role) || typeof active !== "boolean") {
    res.status(400).json({ error: "Provide a valid user, role and active status" }); return;
  }
  if (id === res.locals.user.id) { res.status(400).json({ error: "You cannot change your own account" }); return; }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(1095582785)");
    await client.query("SELECT pg_advisory_xact_lock(1095582786)");
    const result = await client.query("UPDATE admins SET role=$2,active=$3 WHERE id=$1 RETURNING id,email,role,active", [id, role, active]);
    if (!result.rowCount) { await client.query("ROLLBACK"); res.status(404).json({ error: "Account not found" }); return; }
    const remaining = await client.query("SELECT COUNT(*) AS count FROM admins WHERE active AND role='admin'");
    if (Number(remaining.rows[0].count) < 1) { await client.query("ROLLBACK"); res.status(409).json({ error: "At least one active administrator is required" }); return; }
    await client.query("DELETE FROM sessions WHERE admin_id=$1", [id]);
    await recordAudit(client, "user.updated", `Updated ${result.rows[0].email}: ${role}, ${active ? "active" : "disabled"}`, res.locals.user, { type: "user", id: String(id) });
    await client.query("COMMIT");
    res.json(result.rows[0]);
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});

function agent(row: Record<string, unknown>) {
  return { id: row.id, name: row.name, role: row.role, description: row.description, monthlyBudget: Number(row.monthly_budget) / 1e6 };
}
function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}
function readBudget(value: unknown, res: Response): number | undefined {
  try { return usdToMicros(value); } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Invalid budget" }); return undefined;
  }
}

integrationRoutes(app, pool, config.sessionSecret);
organizationRoutes(app, pool);
autonomyRoutes(app, pool, config.providers);

app.get("/api/providers", (_req, res) => res.json([
  { name: "demo", model: "Simulated response", configured: true },
  ...(["openai", "anthropic", "ollama"] as const).map(name => {
    const provider = config.providers.find(p => p.name === name);
    return { name, model: provider?.model ?? "Not configured", configured: !!provider };
  })
]));
app.get("/api/agents", async (_req, res) => {
  const result = await pool.query("SELECT * FROM agents ORDER BY created_at, name");
  res.json(result.rows.map(agent));
});
app.post("/api/agents", async (req, res) => {
  const { name, role, description, monthlyBudget } = req.body ?? {};
  if (!validText(name, 80) || !validText(role, 4000) || !validText(description, 300)) {
    res.status(400).json({ error: "Name, description and role are required and must be within their length limits" }); return;
  }
  const budget = readBudget(monthlyBudget, res); if (budget === undefined) return;
  const id = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query("INSERT INTO agents(id,name,role,description,monthly_budget) VALUES ($1,$2,$3,$4,$5) RETURNING *", [id, name.trim(), role.trim(), description.trim(), budget]);
    await recordAudit(client, "agent.created", `Created agent ${name.trim()}`, res.locals.user, { type: "agent", id });
    await client.query("COMMIT");
    res.status(201).json(agent(result.rows[0]));
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});
app.put("/api/agents/:id", async (req, res) => {
  const { name, role, description, monthlyBudget } = req.body ?? {};
  if (!validText(name, 80) || !validText(role, 4000) || !validText(description, 300)) {
    res.status(400).json({ error: "Name, description and role are required and must be within their length limits" }); return;
  }
  const budget = readBudget(monthlyBudget, res); if (budget === undefined) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query("UPDATE agents SET name=$1, role=$2, description=$3, monthly_budget=$4 WHERE id=$5 RETURNING *", [name.trim(), role.trim(), description.trim(), budget, req.params.id]);
    if (!result.rowCount) { await client.query("ROLLBACK"); res.status(404).json({ error: "Agent not found" }); return; }
    await recordAudit(client, "agent.updated", `Updated agent ${name.trim()}`, res.locals.user, { type: "agent", id: req.params.id });
    await client.query("COMMIT");
    res.json(agent(result.rows[0]));
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});
app.put("/api/budget", async (req, res) => {
  const budget = readBudget(req.body?.monthlyBudget, res); if (budget === undefined) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE settings SET monthly_budget=$1 WHERE id=1", [budget]);
    await recordAudit(client, "budget.updated", `Monthly customer budget set to £${(budget / 1e6).toFixed(2)}`, res.locals.user, { type: "budget", id: "customer" });
    await client.query("COMMIT");
    res.json({ monthlyBudget: budget / 1e6 });
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});

app.get("/api/dashboard", async (_req, res) => {
  const [settings, totals, trend, recent, auditRows, agents, autonomy] = await Promise.all([
    pool.query("SELECT monthly_budget FROM settings WHERE id=1"),
    pool.query(`SELECT COALESCE(SUM(cost) FILTER (WHERE status IN ('completed','failed') AND created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0) AS spent,
      COALESCE(SUM(reserved) FILTER (WHERE status IN ('running','unknown')),0) AS reserved,
      COUNT(*) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS runs,
      COUNT(*) FILTER (WHERE status='unknown') AS unknown FROM runs`),
    pool.query(`SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day,
      COALESCE(SUM(cost),0) AS cost, COUNT(*) AS runs FROM runs
      WHERE created_at >= ((now() AT TIME ZONE 'UTC')::date - interval '13 days') AT TIME ZONE 'UTC'
      GROUP BY 1 ORDER BY 1`),
    pool.query(`SELECT * FROM (
      SELECT id, agent_name, provider, model, status, cost, reserved, created_at, error, source FROM runs WHERE status='unknown'
      UNION ALL
      (SELECT id, agent_name, provider, model, status, cost, reserved, created_at, error, source FROM runs WHERE status <> 'unknown' ORDER BY created_at DESC LIMIT 10)
      ) recent ORDER BY created_at DESC`),
    pool.query("SELECT action, detail, created_at FROM audit_events ORDER BY id DESC LIMIT 12"),
    pool.query(`SELECT a.id,a.name,a.monthly_budget,
      COALESCE(SUM(r.cost) FILTER (WHERE r.status IN ('completed','failed') AND r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0) AS spent,
      COALESCE(SUM(r.reserved) FILTER (WHERE r.status IN ('running','unknown')),0) AS reserved
      FROM agents a LEFT JOIN runs r ON r.agent_id=a.id GROUP BY a.id ORDER BY a.name`),
    pool.query(`SELECT (SELECT COUNT(*) FROM agents WHERE autonomy_enabled AND paused_until IS NULL) AS working,
      (SELECT COUNT(*) FROM agents WHERE autonomy_enabled AND paused_until IS NOT NULL) AS paused,
      (SELECT COUNT(*) FROM agent_tasks WHERE status IN ('queued','running')) AS open_tasks,
      (SELECT COUNT(*) FROM agent_tasks WHERE status='done' AND completed_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS done_tasks,
      (SELECT COUNT(*) FROM goals WHERE status IN ('planning','active','paused')) AS open_goals`)
  ]);
  res.json({
    budget: Number(settings.rows[0].monthly_budget) / 1e6,
    spent: Number(totals.rows[0].spent) / 1e6, reserved: Number(totals.rows[0].reserved) / 1e6,
    runs: Number(totals.rows[0].runs), unknown: Number(totals.rows[0].unknown),
    trend: trend.rows.map(r => ({ day: r.day, cost: Number(r.cost) / 1e6, runs: Number(r.runs) })),
    recent: recent.rows.map(r => ({ ...r, cost: Number(r.cost) / 1e6, reserved: Number(r.reserved) / 1e6 })),
    audit: auditRows.rows,
    agents: agents.rows.map(r => ({ id: r.id, name: r.name, budget: Number(r.monthly_budget) / 1e6, spent: Number(r.spent) / 1e6, reserved: Number(r.reserved) / 1e6 })),
    autonomy: { working: Number(autonomy.rows[0].working), paused: Number(autonomy.rows[0].paused), openTasks: Number(autonomy.rows[0].open_tasks),
      doneTasks: Number(autonomy.rows[0].done_tasks), openGoals: Number(autonomy.rows[0].open_goals) }
  });
});

app.get("/api/audit", async (req, res) => {
  if (!["admin", "auditor"].includes(res.locals.user.role)) {
    res.status(403).json({ error: "Administrator or auditor access required" }); return;
  }
  let filters: ReturnType<typeof auditFilters>;
  try { filters = auditFilters(req.query); }
  catch { res.status(400).json({ error: "Invalid audit filters" }); return; }
  const result = await pool.query(`SELECT id::text, action, detail, actor_id, actor_email, target_type, target_id, created_at
    FROM audit_events WHERE ($1::text IS NULL OR action=$1)
    AND ($2::bigint IS NULL OR id<$2::bigint) ORDER BY id DESC LIMIT $3`,
  [filters.action ?? null, filters.before ?? null, filters.limit + 1]);
  const hasMore = result.rows.length > filters.limit;
  const events = result.rows.slice(0, filters.limit);
  res.json({ events, next: hasMore ? events[events.length - 1].id : null });
});

app.post("/api/runs/:id/reconcile", async (req, res) => {
  const value = req.body?.cost;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000 ||
      Math.abs(value * 1_000_000 - Math.round(value * 1_000_000)) > 1e-5) {
    res.status(400).json({ error: "Confirmed cost must be between £0 and £1,000,000 with up to six decimal places" }); return;
  }
  const cost = Math.round(value * 1_000_000);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query("UPDATE runs SET status='completed',cost=$2,reserved=0,error='Charge manually reconciled by administrator',completed_at=now() WHERE id=$1 AND status='unknown' RETURNING agent_name", [req.params.id, cost]);
    if (!result.rowCount) { await client.query("ROLLBACK"); res.status(404).json({ error: "Unknown run not found or already reconciled" }); return; }
    await recordAudit(client, "run.reconciled", `Reconciled run for ${result.rows[0].agent_name} at £${value.toFixed(6)}`, res.locals.user, { type: "run", id: req.params.id });
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.post("/api/runs", async (req, res) => {
  const { agentId, prompt, provider: providerName, connectionIds, confirmDataSharing } = req.body ?? {};
  if (!validText(agentId, 100) || !validText(prompt, 10000) || !["demo", "openai", "anthropic", "ollama"].includes(providerName)) {
    res.status(400).json({ error: "Choose an agent and provider, and enter a task of at most 10,000 characters" }); return;
  }
  const provider = config.providers.find(p => p.name === providerName);
  if (providerName !== "demo" && !provider) { res.status(400).json({ error: "Provider is not configured by the operator" }); return; }
  const requested: string[] = connectionIds === undefined ? [] : connectionIds;
  if (!Array.isArray(requested) || requested.length > 20 || !requested.every(value => typeof value === "string" && UUID.test(value))) {
    res.status(400).json({ error: "Invalid connection selection" }); return;
  }
  // Tool results are sent to the model provider, so every such run needs a live provider and explicit consent.
  if (requested.length && (!provider || confirmDataSharing !== true)) {
    res.status(400).json({ error: "Using connections requires a live model provider and confirmation that connected data may be sent to it" }); return;
  }
  const outcome = await executeRun(pool, config.providers, config.sessionSecret,
    { agentId, prompt, providerName, connectionIds: requested, requester: res.locals.user, source: "manual" });
  if (outcome.kind === "refused") { res.status(outcome.status).json({ error: outcome.error }); return; }
  const pendingApprovals = outcome.trace.filter(entry => entry.status === "queued").length;
  if (outcome.kind === "failed") { res.status(502).json({ error: outcome.error, id: outcome.id, toolTrace: outcome.trace, pendingApprovals }); return; }
  res.status(201).json({ id: outcome.id, response: outcome.response, cost: outcome.cost / 1e6, inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens,
    simulated: outcome.simulated, toolTrace: outcome.trace, pendingApprovals });
});

app.use(express.static(path.resolve("dist/client"), { index: false }));
app.get("/{*path}", (req, res, next) => {
  if (req.path.startsWith("/api/")) { next(); return; }
  res.sendFile(path.resolve("dist/client/index.html"));
});
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error("Request failed", error);
  if (!res.headersSent) res.status(500).json({ error: "An unexpected error occurred. Check the server logs." });
});
const port = Number(process.env.APP_PORT ?? 3000);
app.listen(port, "0.0.0.0", () => console.log(`AgentMaster listening on port ${port}`));
const tickMs = Number(process.env.AUTONOMY_TICK_MS ?? 15000);
if (Number.isFinite(tickMs) && tickMs > 0) startAutonomy(pool, config.providers, config.sessionSecret, Math.max(200, tickMs));
