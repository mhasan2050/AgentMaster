# AgentMaster MVP

AgentMaster is a **single-customer, demo-stage** agent control plane. The same code and container image can be deployed separately for multiple trial customers, each with its own PostgreSQL database and configuration. It is not yet a production-ready enterprise orchestrator.

## What works today

- Local accounts with server-side sessions, administrator/operator/auditor roles, and optional authenticator-app MFA with single-use recovery codes.
- Optional single-tenant Microsoft Entra sign-in for explicitly approved users.
- Three starter agent roles, plus creating and editing custom text-generation agents.
- Explicit demo mode, which makes no model call, and optional live OpenAI/Anthropic calls.
- Monthly customer and per-agent budgets in GBP (£), usage reservations, an estimated spend trend, and basic audit events.
- Searchable, paginated audit events for administrators and auditors, with CSV export of the events loaded in the portal.
- Local password changes with reauthentication and session revocation.
- Manual reconciliation of unknown charges after a timeout or interrupted provider request.
- A Docker Compose configuration for one instance per customer.
- Administrator-configured connections to business systems (Microsoft 365 mail, IMAP, Jira Cloud, SharePoint, mounted files and network shares, Amazon S3, Azure Blob Storage, and remote MCP servers), each assigned to specific agents.
- Tool-using agent runs: with a live model, an agent decides which of its assigned connections' tools to call, within fixed step and budget limits.
- An approval queue: actions that change data (sending email, Jira comments and issues, approval-gated MCP tools) are only performed after the agent's manager approves the exact request.
- An organization chart for assigning managers to portal users and agents.
- Agents that work on their own (off by default): a standing objective with regular check-ins, event triggers on connected mailboxes, Jira and folders, multi-step goals, long-term memory, follow-through after a manager decides, and delegation between agents.

Agent roles are prompts, **not security identities**: an agent acts through the credentials stored on its assigned connections, not through an identity of its own. Delegated per-user access, approval notifications, durable multi-instance job execution and external deployment targets are not implemented. The [roadmap](ROADMAP.md) tracks the planned components.

## Integrations

Administrators manage everything under **Integrations**: choose a service, enter its settings and credential in the configuration dialog, select the agents that may use it, and optionally allow operators to use it. The agent integration map at the bottom shows each agent's assigned connections, including disabled ones. **Test** checks a connection without running an agent. Credentials are never returned to the browser; leave a secret field blank when editing to keep the stored value.

| Connection | What agents can do | Credential to create | Restriction enforced by the target system |
| --- | --- | --- | --- |
| Microsoft 365 mail | List, search and read one mailbox; optionally create drafts; optionally request sending (approval required) | Entra application secret with `Mail.Read` (plus `Mail.ReadWrite` for drafts, `Mail.Send` for sending) | Only if you scope the application to the mailbox with Exchange Online [Application RBAC](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac) or an [application access policy](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-access-policies) |
| IMAP email | List, search and read one folder, read-only | Mailbox password or app password | The account's own access; the folder is opened read-only |
| Jira Cloud | Search and read issues in listed projects; optionally request comments and new issues (approval required) | Atlassian API token of a dedicated service account | The service account's project permissions; the project list is enforced by this portal only |
| SharePoint | List, search and read plain-text files in one site's default document library | Entra application secret with `Sites.Selected` granted on that site | Yes, when only `Sites.Selected` is granted |
| Files and folders | List, search and read plain-text files in a folder under the mounted location | None | The read-only mount (`AGENT_FILES_DIR`, `/data/files` in the container) |
| Network file shares | Same, for a folder on a share the operator mounted on the host | None in the portal; the mount uses its own account | The mount's account and read-only option (`NETWORK_SHARES_DIR`, `/data/shares`) |
| Amazon S3 (or S3-compatible) | List and read plain-text objects under a prefix | IAM access key limited to `s3:ListBucket` and `s3:GetObject` | The IAM policy; the prefix is enforced by this portal only |
| Azure Blob Storage | List and read plain-text blobs under a prefix | Container-scoped SAS token with Read and List only (others are refused) | The SAS token's scope, permissions and expiry |
| MCP servers, CRM, accounting | Call the tools an administrator enabled on a remote MCP server | Static header credential (for example a bearer token or API key) | Whatever the vendor's credential allows |

CRM and accounting systems are connected through their vendors' MCP servers; there are no vendor-specific CRM or accounting connectors.

**Access model.** A connection can be used in a run only if it is enabled, assigned to the selected agent, and (for operators) marked as usable by operators. The server checks this on every run and again when an approval is performed. Where the table says a restriction is enforced "by this portal only", the stored credential itself could reach more than the portal allows, so create narrowly scoped credentials in the target system. Disabling or deleting a connection stops new use but does not revoke the credential in the target system.

**How a run uses connections.** In **Playground**, select the agent, a live model provider, and the connections to offer. The model chooses which tools to call, up to five model calls and six tool calls per task; each tool result is limited to about 6 KB. Tool results, including mailbox and file content, are sent to the selected model provider and the final response is stored with the run, so each run requires an explicit confirmation. Demo mode cannot use connections because no model is called. A tool-using run reserves a worst-case amount against the budgets (noticeably more than a plain run) and is charged for every model call it makes, including calls made before a failure.

**Organization and approvals.** Administrators assign reporting lines under **Organization**. Active administrators and operators can be managers; auditors remain read-only. The agent's current manager decides its pending requests, including requests queued before a reassignment. If the agent has no active eligible manager, any active administrator may decide. Administrators and auditors can view the full queue; operators see requests for their agents. Sending email, Jira comments and issue creation, and MCP tools set to "Needs approval" are never performed during a run. The request is stored with its exact arguments under **Approvals** and an approved action is performed once, exactly as shown. Requests expire after 72 hours and cannot be approved once the connection is disabled, deleted, unassigned from the agent, or reconfigured to disallow the action. Draft creation in Microsoft 365 does not need approval. If an approved action fails, check the target system before asking again: part of it may have taken effect.

**MCP servers.** After saving an MCP connection, open **Tools**, select **Discover tools**, and enable only the tools agents need, each as "Needs approval" or "Runs automatically". Nothing is callable until enabled. Tool names, descriptions and schemas are pinned at discovery; if a later discovery finds that an enabled tool changed, it is switched off until re-enabled. Only remote servers using the Streamable HTTP transport with a static header credential are supported: interactive OAuth sign-in, the legacy SSE transport, and local (stdio) servers are not. A server sees every argument an agent sends it and its output is fed to the model, so connect only servers you trust.

**Files and network shares.** The deployment operator decides what is mounted; the administrator decides which mounted folder each agent may read. Compose mounts `./customer-data/<project>/files` and `./customer-data/<project>/shares` read-only by default; set `AGENT_FILES_DIR` and `NETWORK_SHARES_DIR` to use other host paths. Mount SMB/CIFS or NFS shares on the host with a read-only service account beneath the shares directory **before** starting the app. The container runs as an unprivileged user, so the files must be world-readable or owned appropriately. Only plain-text files (for example `.txt`, `.md`, `.csv`, `.json`) can be read; Office and PDF documents are not parsed yet. The same limit applies to SharePoint, S3 and Azure Blob.

**Endpoints.** Microsoft, Atlassian, AWS and Azure connections only contact those vendors' fixed domains. MCP servers, S3-compatible endpoints and IMAP hosts are administrator-supplied: HTTPS (or TLS) is required, certificates are verified (IMAP accepts an additional private CA certificate), redirects are refused (an MCP server may only redirect within its own origin), and link-local and loopback addresses are refused. Private network addresses are allowed so on-premises systems can be reached; restrict the VM's outbound network if administrators should not be able to reach arbitrary internal hosts. Setting `ALLOW_LOCAL_CONNECTORS=true` additionally permits plain HTTP and loopback and is for development only.

**Limits you should know about.**

- Content read from email, files, issues and MCP servers is untrusted and can contain instructions aimed at the model (prompt injection). The agent is told to treat it as data, results are size-limited, and data-changing actions need human approval, but none of this is a complete defense. Review approval requests carefully and do not set data-changing MCP tools to run automatically.
- Connection credentials are encrypted in the database with a key derived from `SESSION_SECRET`. Protect and back up that secret with the database; there is no key rotation, and losing it makes stored credentials unreadable. A dedicated secret manager is still planned.
- Prompts, responses, tool activity and approval requests (including email text) are stored in the database. Responses are visible under the existing coarse workspace roles; approval requests are visible to administrators, auditors, and the assigned manager.
- Verified so far: the S3 connector against a signature-checking S3-compatible server, the IMAP connector against a real IMAP server, and the MCP connector against a real Streamable HTTP server, all running locally. Microsoft 365, SharePoint, Jira and Azure Blob have only been tested against simulated services, not real tenants or accounts. Validate each with your own test resources before relying on it.

## Agents working on their own

Under **Autonomy**, administrators decide which agents may work without a person pressing Run. Auditors can view the page; operators cannot. Everything is off until switched on per agent.

- **Standing objective and check-ins.** An agent checks in on its objective every 5 minutes to 7 days (**Check in now** starts one immediately). Leave the objective blank for an agent that should only react to triggers, goals and delegated work.
- **Event triggers.** A trigger watches an enabled connection assigned to the agent (Microsoft 365 or IMAP mail, Jira, SharePoint, files and shares, S3, Azure Blob) every 5–1,440 minutes. The first check only records what already exists; each later new or changed item becomes a task with the trigger's instructions.
- **Goals.** A goal is broken into up to five steps (a fixed three-step plan with the demo model), worked through one step at a time with each step's outcome carried into the next, and summarised at the end.
- **Memory.** Agents with memory on can save notes with a built-in `remember` ability; administrators can also add and forget notes. Notes are stored in the instance's PostgreSQL database (`agent_memories`, at most 200 per agent, oldest forgotten first, repeated notes refreshed rather than duplicated). The latest 20 notes, plus summaries of the agent's last five autonomous tasks, are added to the system prompt of autonomous runs, so **memory is sent to the model provider**. Do not store secrets in memory. Manual Playground runs do not use recent-task recall.
- **Follow-through.** When a manager approves or rejects an agent's request, an agent with autonomy on gets a follow-up task with the outcome and continues the work.
- **Delegation.** An agent may hand work to colleagues an administrator allowed it to delegate to (with a built-in `delegate_to_agent` ability), if that colleague has autonomy on. The result comes back to the requester as a follow-up. Chains stop at a depth of three.

**Safety.** Autonomous runs use the same budgets, approval queue and audit log as people: data-changing actions still wait for the agent's manager. Using connections on its own requires a live model provider and an administrator's confirmation that connected data may be sent to it. If an autonomous task fails or is blocked by a budget, the agent pauses until the next budget month; an administrator can **Resume** it. Switching autonomy off cancels the agent's queued tasks. A single background worker in the app process checks for due work every 15 seconds (`AUTONOMY_TICK_MS`); a task that was running during a restart is marked failed rather than retried, and its goal is paused, so check its effects before resuming the goal. With the demo model, results are simulated and cost nothing.

## One-command demo on a Mac

With Docker Desktop installed, run from the project root:

```sh
scripts/demo-up.sh            # build, start, load demo org, print sign-in details, open the browser
scripts/demo-up.sh status     # container status; also: logs, credentials
scripts/demo-up.sh up --llm   # same, and connect OpenAI, Anthropic, or local Ollama
scripts/demo-up.sh llm        # connect or change the model on an existing demo
scripts/demo-up.sh llm-off    # remove model settings; back to the free demo model
scripts/demo-up.sh down       # stop, keeping data
scripts/demo-up.sh reset      # delete the demo database and generated credentials
```

This runs the same image and Compose stack (app + PostgreSQL) used for customer deployments, bound to `127.0.0.1` only, as Compose project `agentmaster-demo`. On first run it generates unique passwords and secrets in `~/.agentmaster-demo/demo.env` (mode `0600`, outside the repository). It also creates two operator line managers, puts them under the administrator, and assigns the starter agents to them so the org chart and manager approval queues are populated. On first run it also switches on autonomy for Customer Support (an objective that saves a memory note and delegates a refund check to Finance Assistant) and Finance Assistant (a three-step supplier review goal), so **Autonomy** shows work in progress straight away; later runs leave these settings alone. Sample read-only files are placed in `~/.agentmaster-demo/files`. The free demo provider needs no AI keys. The `llm` command can configure OpenAI or Anthropic (API key, model and GBP prices) or local Ollama (model and base URL, no API key or model price); it rebuilds and restarts the app with the selected settings. Ollama must already be running on the host; the default URL `http://host.docker.internal:11434/v1` connects from Docker Desktop. Cloud model prompts and connected data are sent to the provider and billed to your account, so use demo data and set a provider-side spending limit. For scripted setup, set `DEMO_LLM_PROVIDER` and `DEMO_LLM_MODEL`; OpenAI/Anthropic additionally need `DEMO_LLM_API_KEY`, `DEMO_LLM_INPUT_PRICE` and `DEMO_LLM_OUTPUT_PRICE`, while Ollama optionally accepts `DEMO_LLM_BASE_URL`. Override the port on first run with `DEMO_PORT=3081` (it is then saved in the env file) and the location with `DEMO_HOME`. This is plain HTTP on localhost for demonstrations, not a customer deployment.

## Run a local demo

Prerequisites: Node.js 22 or later, npm, and PostgreSQL. Alternatively, use the Compose instructions below with Docker.

1. Create a dedicated empty PostgreSQL database.
2. Install and build:

   ```sh
   npm ci
   npm run build
   ```

3. Configure and run. Replace credentials with your own; never use these placeholders in a customer deployment:

   ```sh
   export DATABASE_URL='postgres://YOUR_USER:YOUR_PASSWORD@127.0.0.1:5432/YOUR_DATABASE'
   export CUSTOMER_NAME='Demo Workspace'
   export ADMIN_EMAIL='admin@example.com'
   export ADMIN_PASSWORD='REPLACE_WITH_A_LONG_UNIQUE_PASSWORD'
   export SESSION_SECRET='REPLACE_WITH_AT_LEAST_32_RANDOM_CHARACTERS'
   export PUBLIC_ORIGIN='http://127.0.0.1:3000'
   export COOKIE_SECURE=false
   export TRUST_PROXY=false
   npm start
   ```

4. Open `http://127.0.0.1:3000` and sign in with the configured initial administrator. The starter agents and demo provider work without external keys.

`ADMIN_EMAIL` and `ADMIN_PASSWORD` create the first administrator **only when the database is first initialized**. Changing them later does not change the stored account. Existing MVP databases are upgraded on startup; back up the database before upgrading. Signed-in local users can change their passwords in **Identity & access**; this requires the current password and, if enabled, a fresh MFA or recovery code, and signs the user out on all devices. There is no self-service password reset yet. Sessions expire after 12 hours. The application stores password hashes, but keep deployment environment files and backups protected.

### Local users and MFA

The **Identity & access** page lets administrators create local users, change other users' roles, and disable or re-enable them. Changing a user's role or status revokes their sessions. You cannot change your own role or disable your own account. Administrators may manage configuration and accounts; operators can execute runs; auditors have read-only access. All roles can view workspace data and enroll their own MFA. These are coarse portal permissions, not per-agent or business-system permissions.

Each user can enable a TOTP authenticator by re-entering their password, adding the displayed secret to their app, and entering the verification code. Save the ten displayed recovery codes securely: each works once, and the codes cannot be displayed again. Sign in with the password and an authenticator or unused recovery code. A used authenticator time step cannot be reused, including immediately after enrollment; wait for the next code if necessary. MFA is optional, not centrally enforced. Rate limits are process-local and are reset by a restart.

If all authenticators and recovery codes are lost, there is no self-service or break-glass recovery flow yet. Contact the deployment operator and follow a separately approved, audited database recovery procedure; do not rely on the environment variables to reset the account. The MFA secret is encrypted using a key derived from `SESSION_SECRET`; **back up this secret with the database**. Changing or losing it invalidates sessions and makes enrolled MFA secrets and recovery codes unusable. Safe key rotation and managed secrets remain planned.

The app must be started from the project root, as it serves the built UI from `dist/client`. `APP_PORT` changes the application port; set `PUBLIC_ORIGIN` to the exact browser origin, without a trailing slash. Local HTTP and `COOKIE_SECURE=false` are for local testing only.

## Create a customer trial without a fork

Use the **same checked-out release or image**, a distinct private environment file, and a distinct Compose project name for each customer. Compose project names isolate the app, network, and database volume. Provision separate VMs or stronger infrastructure boundaries where customer policy requires them.

1. On a suitable VM, install Docker and the Compose plugin. Put the application release in a controlled directory. Configure backups and monitoring for the VM and its Docker volumes.
2. Store each customer's `.env` file **outside the checkout**, readable only by the operator. Copy the settings from [.env.example](.env.example). Generate a different administrator password, session secret, and database password for each customer. Use a URL-safe alphanumeric database password (for example `openssl rand -hex 32`), because the Compose database connection string embeds it in a URL. Never share customer credentials.
   Alternatively, generate a new environment file with the trial setup CLI (the target directory must already exist and be private):

   ```sh
   node scripts/create-trial.mjs --slug acme --customer 'Acme Trial' \
     --email admin@example.com --origin https://agents.example.com \
     --port 3001 --output /secure/path/acme.env
   ```

   The command creates a new file with mode `0600`, generates unique credentials, and refuses to overwrite an existing file. Read and securely deliver the initial password from the protected file. It does **not** start containers, configure DNS/TLS, create an instance registry, check whether a port or slug is already in use, or manage the trial lifecycle. Ensure the slug, port, hostname, and environment file are unique per customer.
3. Set a unique `CUSTOMER_NAME`, `PORT` and `PUBLIC_ORIGIN`; `PUBLIC_ORIGIN` must be the external HTTPS origin. Keep `COOKIE_SECURE=true` and `TRUST_PROXY=true` when using the proxy described below. Keep live provider variables empty if demo mode is sufficient.
4. From the project directory, start the customer instance:

   ```sh
   docker compose --env-file /secure/path/acme.env -p agentmaster-acme up -d --build
   docker compose --env-file /secure/path/acme.env -p agentmaster-acme ps
   docker compose --env-file /secure/path/acme.env -p agentmaster-acme logs app
   ```

   For another customer, use another environment file, a different project name such as `agentmaster-example`, a different port, and a different hostname. Do not reuse the database volume, session secret, or credentials.

5. Put a trusted TLS reverse proxy in front of the app, routing the customer's hostname to `127.0.0.1:<PORT>`. The app port is bound to localhost by Compose. The proxy must terminate HTTPS, set the original client address safely, and be the **only** network route to the app; `TRUST_PROXY=true` trusts one proxy hop. Configure DNS, certificate renewal, firewall rules, and proxy authentication/rate limiting according to your security requirements. Confirm the login and a demo run over the external HTTPS hostname.

The application currently serves its own frontend from the VM. **Hosting the portal separately on Hostinger is not implemented**: this MVP assumes same-origin cookies and API calls. Supporting a separately hosted portal requires an explicit cross-origin authentication and deployment design, rather than copying the static files alone.

There is no automated customer provisioning UI or account lifecycle management yet. Applying updates to a customer means deploying a new version of the common release to that customer's Compose project. Test upgrades and restore from backup before applying them to a customer. Do not run multiple app replicas against one database: startup recovery assumes one app process.

## Optional Microsoft Entra ID sign-in

1. In the customer's Entra tenant, register a **single-tenant web application**. Add the exact web redirect URI `https://YOUR_PORTAL_ORIGIN/api/auth/entra/callback` (for example `https://agents.example.com/api/auth/entra/callback`). Create a client secret and apply your organization's assignment, conditional access, and MFA policies. Do not use the Graph API or request business-data permissions for this login.
2. Set `ENTRA_TENANT_ID` to the tenant UUID, `ENTRA_CLIENT_ID` to the application UUID, and `ENTRA_CLIENT_SECRET` in the private environment file; restart the app. All three are required together. The public origin must use HTTPS except on localhost. Secret rotation requires updating configuration and restarting the app.
3. Sign in as a local administrator. Under **Identity & access**, approve a Microsoft account using the user's **object ID in the configured tenant**, display email, and portal role. This creates a separate account: email addresses do not automatically link existing local users. A matching local email cannot be reused. Microsoft sign-in cannot be used until explicitly approved.
4. The user selects **Sign in with Microsoft**. The app uses authorization code flow with PKCE, state, nonce, issuer, signature, audience, tenant and object-ID validation. Roles are assigned locally, not from Entra group claims. MFA for Microsoft accounts is controlled by Entra policies, not the local authenticator setting.

Changing the configured tenant does not transfer approved accounts: approvals are bound to both tenant and object ID. Disabling an account in the portal revokes its sessions immediately; disabling it in Entra prevents future sign-ins but does not automatically revoke existing portal sessions, which can last up to 12 hours. Portal sign-out does not sign the user out of Microsoft. Account provisioning/deprovisioning synchronization, Entra sign-out, SAML, SCIM, and continuous access evaluation are not implemented. Keep a secure local administrator as a recovery path. Real Entra setup has not been validated without a customer tenant; automated tests use a mock identity provider.

## Optional live models

Set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, the matching model name, and **both** input and output prices in GBP (£) per million tokens in the customer environment file (convert the provider's USD list price at your chosen exchange rate). Prices must be positive. Check the current model identifier, availability, pricing, and data-processing terms with the provider; the sample model names are examples, not guarantees. Restart the customer app after changing configuration.

#### Run with local Ollama

Install Ollama, download a model, and make sure its server is running:

```sh
ollama pull qwen3:8b
ollama serve
```

In the private environment file, configure the model and Ollama's OpenAI-compatible API base URL:

```sh
OLLAMA_MODEL=qwen3:8b
OLLAMA_BASE_URL=http://127.0.0.1:11434/v1
```

If AgentMaster runs in Docker Compose while Ollama runs on the same macOS or Windows host, use `OLLAMA_BASE_URL=http://host.docker.internal:11434/v1` instead. For Linux, configure a host-reachable Ollama address and ensure Docker can access it. With `npm start` running directly on the same machine as Ollama, `127.0.0.1` is appropriate. Restart AgentMaster, then choose **Ollama** in Playground or the autonomy settings. Ollama runs locally and is configured at zero model cost; connected-system data remains accessible to that local model, so use connections and prompts accordingly. Ollama models vary in tool-calling support, and some may not work well with agent tools.

AgentMaster requests Ollama's non-thinking mode so thinking tokens do not exhaust the response limit before an answer is produced. Check `ollama list` and ensure the configured model matches an installed model; a missing model returns HTTP 404.

Only the selected provider receives the task and agent role, plus, when connections are used, the tool definitions and whatever the agent's tools return. No live credentials are configured by default. Configuration is operator-managed, not editable in the portal. OpenAI and Anthropic use their official endpoints; Ollama uses the configured local OpenAI-compatible endpoint. OpenAI and Anthropic response handling is implemented but has only been tested here with a mocked provider, not a real paid account. Model-specific parameters or API changes may require adapter updates.

### Budget behavior and limitations

- Budgets reset monthly in **UTC**, are in GBP (£), and count only calls routed through this app. Demo calls cost zero. Defaults are £50 per customer and £20 per starter agent; change them in the portal.
- Before a live call, the app atomically reserves an estimated cost against both limits. A request is blocked if the reservation does not fit. Reservations for running or uncertain calls remain held across month boundaries.
- The input-token reservation is a conservative byte-based estimate, **not a provider-guaranteed maximum**. Actual usage, provider pricing, cached token pricing, additional charges, and rounding can differ. A completed call can exceed its reservation or budget. These are best-effort guardrails, not a guaranteed financial cap; use provider-side limits and billing alerts as well.
- Interrupted requests and ambiguous errors become `unknown` and retain their reservation. Check provider billing, then use **Activity log → Reconcile** to enter a confirmed charge and release it. Do not enter zero unless verified. On restart, interrupted live calls are marked unknown. Manual reconciliations are included in estimated spend in the run's original UTC month.
- The trend displays days with activity in the last 14 days; it is not an invoice, forecast, or provider billing reconciliation. Rates used at call time are saved with the run. There is no automatic invoice sync or export.

## Security and operations limitations

This MVP is suitable for a controlled demonstration, **not production or sensitive customer data**. In particular:

- There is no platform-wide mandatory MFA policy, self-service password reset, general-purpose enterprise federation, customer-defined roles, per-agent identity in the target systems, secret manager, database encryption-at-rest configuration, external audit archive, retention/deletion controls, or independent security review.
- Prompt and response text are stored in the customer's PostgreSQL database. Audit and activity data are mutable by database administrators and are not tamper-proof. Avoid real personal, financial, or confidential data in demos.
- Audit events created after this upgrade record an actor and target where available. Older events and unauthenticated events may not. CSV export includes only the events loaded in the browser, not the entire audit history; load older events before exporting. This export is not a SIEM integration or an immutable archive.
- Provider keys live in environment variables; protect host access and process/container configuration. Connection credentials live encrypted in the database (see Integrations). Neither is sent to the browser. Add a dedicated secret manager before production.
- Login and MFA-enrollment throttling are in memory and per application process; put a trusted rate limiter in front of the service. Backups, recovery, monitoring, patching, and certificates are operator responsibilities.
- HTTPS is required outside local development. Do not expose PostgreSQL or the application port directly to the internet. This is a standalone admin account, not an enterprise identity solution.

## Validation

```sh
npm run build
npm test
```

The tests replace outbound HTTP with simulated Microsoft, Atlassian, AWS, Azure and model-provider responses, and start a local MCP server; nothing is sent to a third party. The database-backed integration test is skipped unless `TEST_DATABASE_URL` points to a dedicated PostgreSQL database. After building, run:

```sh
TEST_DATABASE_URL='postgres://USER:PASSWORD@127.0.0.1:5432/TEST_DATABASE' npm test
```

The tests create and remove uniquely named schemas in that database, start local apps on ports 33139 and 33141, and replace outbound provider requests with mocks. They exercise login, password changes, MFA, audit access and pagination, Entra validation, demo execution, budget concurrency, uncertain charges, and reconciliation. They require permission to create schemas. Use a disposable test database, not customer data.
