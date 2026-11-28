import { randomBytes, scryptSync } from "node:crypto";
import pg from "pg";

export const makePool = (connectionString: string) => new pg.Pool({ connectionString });
export type Pool = pg.Pool;

export function passwordHash(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export async function initialize(pool: Pool, email: string, password: string) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      email text NOT NULL, password_hash text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash text PRIMARY KEY, expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      monthly_budget bigint NOT NULL CHECK (monthly_budget >= 0)
    );
    CREATE TABLE IF NOT EXISTS agents (
      id text PRIMARY KEY, name text NOT NULL, role text NOT NULL,
      description text NOT NULL, monthly_budget bigint NOT NULL CHECK (monthly_budget >= 0),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS runs (
      id text PRIMARY KEY, agent_id text NOT NULL REFERENCES agents(id), agent_name text NOT NULL,
      provider text NOT NULL, model text NOT NULL, prompt text NOT NULL,
      response text, status text NOT NULL, reserved bigint NOT NULL DEFAULT 0,
      cost bigint NOT NULL DEFAULT 0, input_tokens integer, output_tokens integer,
      input_price numeric, output_price numeric, error text,
      created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id bigserial PRIMARY KEY, action text NOT NULL, detail text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS runs_created_at_idx ON runs(created_at);
    CREATE INDEX IF NOT EXISTS audit_created_at_idx ON audit_events(created_at);
  `);
  await pool.query(`
    ALTER TABLE admins DROP CONSTRAINT IF EXISTS admins_id_check;
    CREATE SEQUENCE IF NOT EXISTS admin_id_seq START 2;
    ALTER TABLE admins ALTER COLUMN id SET DEFAULT nextval('admin_id_seq');
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'admin';
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS mfa_secret text;
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS mfa_last_step bigint;
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS entra_oid text;
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS entra_tenant text;
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS manager_id integer REFERENCES admins(id);
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS manager_id integer REFERENCES admins(id);
    CREATE UNIQUE INDEX IF NOT EXISTS admins_entra_identity_unique ON admins (entra_tenant, entra_oid) WHERE entra_oid IS NOT NULL;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS admin_id integer NOT NULL DEFAULT 1;
    ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS actor_id integer;
    ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS actor_email text;
    ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS target_type text;
    ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS target_id text;
    CREATE UNIQUE INDEX IF NOT EXISTS admins_email_unique ON admins (lower(email));
    CREATE TABLE IF NOT EXISTS mfa_enrollments (
      admin_id integer PRIMARY KEY REFERENCES admins(id) ON DELETE CASCADE,
      secret text NOT NULL, expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
      admin_id integer NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      code_hash text NOT NULL, PRIMARY KEY (admin_id, code_hash)
    );
    CREATE TABLE IF NOT EXISTS oidc_transactions (
      state_hash text PRIMARY KEY, browser_hash text NOT NULL, nonce text NOT NULL,
      verifier text NOT NULL, expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mailbox_integrations (
      id text PRIMARY KEY, name text NOT NULL, tenant_id text NOT NULL,
      client_id text NOT NULL, client_secret text NOT NULL, mailbox_id text NOT NULL,
      agent_id text NOT NULL REFERENCES agents(id), enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE runs ADD COLUMN IF NOT EXISTS integration_id text;
    CREATE TABLE IF NOT EXISTS connections (
      id text PRIMARY KEY, type text NOT NULL, name text NOT NULL, config jsonb NOT NULL, secret text NOT NULL,
      enabled boolean NOT NULL DEFAULT true, operator_use boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS connection_agents (
      connection_id text NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
      agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      PRIMARY KEY (connection_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS pending_actions (
      id text PRIMARY KEY, run_id text NOT NULL, agent_id text NOT NULL, agent_name text NOT NULL,
      connection_id text NOT NULL, connection_name text NOT NULL, tool text NOT NULL, arguments jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending', requested_by integer, requested_email text,
      decided_by integer, decided_email text, result text,
      created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS pending_actions_created_idx ON pending_actions(created_at);
    ALTER TABLE runs ADD COLUMN IF NOT EXISTS tool_trace jsonb;
  `);
  // Autonomous work: every run that a person did not start in the Playground comes from the agent_tasks queue.
  await pool.query(`
    ALTER TABLE runs ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
    ALTER TABLE runs ADD COLUMN IF NOT EXISTS task_id text;
    ALTER TABLE runs ADD COLUMN IF NOT EXISTS depth integer NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS runs_agent_completed_idx ON runs(agent_id, completed_at);
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS autonomy_enabled boolean NOT NULL DEFAULT false;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS objective text;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS interval_minutes integer NOT NULL DEFAULT 60;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS next_run_at timestamptz;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS paused_until timestamptz;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS pause_reason text;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS work_provider text NOT NULL DEFAULT 'demo';
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS work_connection_ids text[] NOT NULL DEFAULT '{}';
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS work_consent_email text;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS work_consent_at timestamptz;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS memory_enabled boolean NOT NULL DEFAULT true;
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS delegates text[] NOT NULL DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS agent_tasks (
      id text PRIMARY KEY, agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      kind text NOT NULL, title text NOT NULL, prompt text NOT NULL, status text NOT NULL DEFAULT 'queued',
      depth integer NOT NULL DEFAULT 0, parent_run_id text, requested_by_agent text, goal_id text, goal_step_id text, trigger_id text,
      run_id text, result text, created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, completed_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS agent_tasks_status_idx ON agent_tasks(status, created_at);
    CREATE TABLE IF NOT EXISTS agent_memories (
      id text PRIMARY KEY, agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      content text NOT NULL, source text NOT NULL, author text, run_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS agent_memories_agent_idx ON agent_memories(agent_id, created_at);
    CREATE TABLE IF NOT EXISTS agent_triggers (
      id text PRIMARY KEY, agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      connection_id text NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
      instructions text NOT NULL, interval_minutes integer NOT NULL, enabled boolean NOT NULL DEFAULT true,
      seen text[], next_check_at timestamptz NOT NULL DEFAULT now(), last_checked_at timestamptz, last_error text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS goals (
      id text PRIMARY KEY, agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      title text NOT NULL, objective text NOT NULL, status text NOT NULL DEFAULT 'planning',
      error text, summary text, created_email text, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS goal_steps (
      id text PRIMARY KEY, goal_id text NOT NULL REFERENCES goals(id) ON DELETE CASCADE, position integer NOT NULL,
      description text NOT NULL, status text NOT NULL DEFAULT 'pending', result text, run_id text
    );
  `);
  await pool.query("INSERT INTO admins(id, email, password_hash) VALUES (1, $1, $2) ON CONFLICT DO NOTHING", [email, passwordHash(password)]);
  await pool.query("INSERT INTO settings(monthly_budget) VALUES (50000000) ON CONFLICT DO NOTHING");
  await pool.query(`
    INSERT INTO agents (id, name, role, description, monthly_budget) VALUES
    ('customer-support', 'Customer Support', 'You are a professional customer support assistant. Draft clear, empathetic responses. Never invent policies or claim to have taken actions.', 'Draft thoughtful responses to customer questions.', 20000000),
    ('research-assistant', 'Research Assistant', 'You are a careful research assistant. Summarize the information provided, identify uncertainty, and do not invent sources.', 'Turn information into concise, useful summaries.', 20000000),
    ('finance-assistant', 'Finance Assistant', 'You are a finance assistant. Help organize information, state assumptions, and do not claim to access financial systems.', 'Organize financial information and draft reports.', 20000000)
    ON CONFLICT DO NOTHING
  `);
  const interrupted = await pool.query(`UPDATE runs SET
    status=CASE WHEN provider='demo' THEN 'failed' ELSE 'unknown' END,
    error='Server restarted during the run; verify the provider charge',
    completed_at=now() WHERE status='running' RETURNING id`);
  if (interrupted.rowCount) {
    await audit(pool, "runs.interrupted", `${interrupted.rowCount} interrupted run(s) require review`);
  }
  // An approved action may or may not have reached the target system before the restart.
  const actions = await pool.query(`UPDATE pending_actions SET status='failed',
    result='Server restarted while this action was being performed; verify the outcome in the target system'
    WHERE status='executing' RETURNING id`);
  if (actions.rowCount) {
    await audit(pool, "approval.interrupted", `${actions.rowCount} approved action(s) were interrupted and require review`);
  }
  const tasks = await pool.query(`UPDATE agent_tasks SET status='failed', result='Server restarted while this task was running', completed_at=now()
    WHERE status='running' RETURNING id`);
  await pool.query(`UPDATE goal_steps SET status='failed', result='Server restarted while this step was running' WHERE status='running'`);
  await pool.query(`UPDATE goals SET status='paused', error='Server restarted while the goal was in progress; resume it to continue'
    WHERE status IN ('active','planning') AND (EXISTS (SELECT 1 FROM goal_steps s WHERE s.goal_id=goals.id AND s.status='failed')
      OR EXISTS (SELECT 1 FROM agent_tasks t WHERE t.goal_id=goals.id AND t.id = ANY($1)))`, [tasks.rows.map(row => row.id)]);
  if (tasks.rowCount) await audit(pool, "tasks.interrupted", `${tasks.rowCount} autonomous task(s) were interrupted by a restart`);
}

export async function audit(pool: Pool, action: string, detail: string) {
  await pool.query("INSERT INTO audit_events(action, detail) VALUES ($1, $2)", [action, detail]);
}
