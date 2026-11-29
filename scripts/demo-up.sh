#!/usr/bin/env bash
# Stand up a lightweight, production-like AgentMaster demo on a Mac.
# Uses the same Docker image and Compose stack as customer deployments (app + PostgreSQL),
# bound to localhost only. Secrets are generated once and kept outside the repository.
#
#   scripts/demo-up.sh [up|status|logs|credentials|llm|llm-off|down|reset] [--llm] [--no-open]
#
#   up --llm   also connect a model (OpenAI, Anthropic, or local Ollama); "llm" does this on its own
#   llm-off    remove model settings and return to the free demo model
#
# Environment overrides: DEMO_PORT (default 3080), DEMO_HOME (default ~/.agentmaster-demo).
# Non-interactive model: DEMO_LLM_PROVIDER (openai|anthropic|ollama), DEMO_LLM_MODEL.
# OpenAI/Anthropic also need DEMO_LLM_API_KEY and prices (GBP per million tokens);
# Ollama optionally accepts DEMO_LLM_BASE_URL (defaults to host.docker.internal).
set -euo pipefail

PROJECT="agentmaster-demo"
PORT="${DEMO_PORT:-3080}"
DEMO_HOME="${DEMO_HOME:-$HOME/.agentmaster-demo}"
ENV_FILE="$DEMO_HOME/demo.env"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OPEN_BROWSER=true
CONFIGURE_LLM=false
COMMAND="up"

for arg in "$@"; do
  case "$arg" in
    up|status|logs|credentials|llm|llm-off|down|reset) COMMAND="$arg" ;;
    --llm) CONFIGURE_LLM=true ;;
    --no-open) OPEN_BROWSER=false ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1;34m▸\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

compose() { docker compose --env-file "$ENV_FILE" -p "$PROJECT" -f "$REPO_ROOT/compose.yaml" "$@"; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | head -n 1 | sed "s/^'//; s/'$//"; }

require_tools() {
  [[ "$(uname -s)" == "Darwin" ]] || echo "Note: this script is written for macOS; continuing anyway." >&2
  for tool in docker openssl curl; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is required. Install Docker Desktop from https://www.docker.com/products/docker-desktop/"
  done
  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required (included with Docker Desktop)."
  if ! docker info >/dev/null 2>&1; then
    if [[ "$(uname -s)" == "Darwin" ]] && open -a Docker >/dev/null 2>&1; then
      say "Starting Docker Desktop…"
      for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && return 0; sleep 2; done
    fi
    fail "Docker is not running. Start Docker Desktop and try again."
  fi
}

require_env() { [[ -f "$ENV_FILE" ]] || fail "No demo environment found at $ENV_FILE. Run: $0 up"; }

create_env() {
  [[ -f "$ENV_FILE" ]] && return 1
  umask 077
  mkdir -p "$DEMO_HOME/files" "$DEMO_HOME/shares"
  chmod 700 "$DEMO_HOME"
  secret() { openssl rand -hex "$1"; }
  cat > "$ENV_FILE" <<EOF
# AgentMaster demo environment — generated $(date -u +%Y-%m-%dT%H:%M:%SZ). Keep private.
CUSTOMER_NAME='Demo Company'
ADMIN_EMAIL='admin@example.com'
ADMIN_PASSWORD=$(secret 10)
POSTGRES_PASSWORD=$(secret 32)
SESSION_SECRET=$(secret 32)
PORT=$PORT
PUBLIC_ORIGIN='http://127.0.0.1:$PORT'
COOKIE_SECURE=false
TRUST_PROXY=false
ALLOW_LOCAL_CONNECTORS=false
AGENT_FILES_DIR='$DEMO_HOME/files'
NETWORK_SHARES_DIR='$DEMO_HOME/shares'
# Demo-only accounts created by this script (operators who approve their agents' actions).
DEMO_OPS_MANAGER_EMAIL='ops.manager@example.com'
DEMO_OPS_MANAGER_PASSWORD=$(secret 10)
DEMO_FINANCE_MANAGER_EMAIL='finance.manager@example.com'
DEMO_FINANCE_MANAGER_PASSWORD=$(secret 10)
EOF
  chmod 600 "$ENV_FILE"
  cat > "$DEMO_HOME/files/welcome.txt" <<'EOF'
Demo Company — customer service policy (sample)
Refunds are accepted within 30 days with proof of purchase.
Priority customers receive a reply within 4 business hours.
EOF
  return 0
}

port_in_use() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 && ! compose ps --status running --services 2>/dev/null | grep -qx app
}

wait_until_ready() {
  local url="http://127.0.0.1:$(env_value PORT)/api/auth/options"
  say "Waiting for the application to become ready…"
  for _ in $(seq 1 90); do
    curl -fsS -o /dev/null "$url" 2>/dev/null && return 0
    sleep 2
  done
  compose logs --tail 40 app >&2 || true
  fail "The application did not become ready within 3 minutes (logs above)."
}

# Creates two line managers and maps the starter agents to them, so the org chart and
# manager approval queues are populated. Idempotent; runs inside the app container.
seed_demo_data() {
  say "Loading demo organization (managers, agent assignments and autonomous work)…"
  compose exec -T \
    -e SEED_ADMIN_EMAIL="$(env_value ADMIN_EMAIL)" -e SEED_ADMIN_PASSWORD="$(env_value ADMIN_PASSWORD)" \
    -e SEED_OPS_EMAIL="$(env_value DEMO_OPS_MANAGER_EMAIL)" -e SEED_OPS_PASSWORD="$(env_value DEMO_OPS_MANAGER_PASSWORD)" \
    -e SEED_FIN_EMAIL="$(env_value DEMO_FINANCE_MANAGER_EMAIL)" -e SEED_FIN_PASSWORD="$(env_value DEMO_FINANCE_MANAGER_PASSWORD)" \
    app node --input-type=module - <<'JS'
const base = "http://127.0.0.1:3000";
const env = process.env;
let cookie = "";
async function call(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", origin: env.PUBLIC_ORIGIN, cookie },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const data = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 409) throw new Error(`${method} ${path}: ${response.status} ${data.error ?? ""}`);
  return data;
}
await call("POST", "/api/login", { email: env.SEED_ADMIN_EMAIL, password: env.SEED_ADMIN_PASSWORD });
for (const [email, password] of [[env.SEED_OPS_EMAIL, env.SEED_OPS_PASSWORD], [env.SEED_FIN_EMAIL, env.SEED_FIN_PASSWORD]])
  await call("POST", "/api/users", { email, password, role: "operator" });
const org = await call("GET", "/api/organization");
const id = email => org.users.find(user => user.email === email.toLowerCase())?.id;
const admin = id(env.SEED_ADMIN_EMAIL), ops = id(env.SEED_OPS_EMAIL), fin = id(env.SEED_FIN_EMAIL);
const assign = (kind, target, managerId) => call("PUT", `/api/organization/${kind}/${target}`, { managerId });
await assign("users", ops, admin);
await assign("users", fin, admin);
for (const agent of org.agents) {
  if (agent.manager_id) continue;
  if (agent.id === "customer-support" || agent.id === "research-assistant") await assign("agents", agent.id, ops);
  if (agent.id === "finance-assistant") await assign("agents", agent.id, fin);
}
// Agents working on their own: set up once, so later re-runs keep whatever was changed in the console.
const autonomy = await call("GET", "/api/autonomy");
if (!autonomy.agents.some(agent => agent.enabled) && !autonomy.goals.length) {
  const work = (agentId, objective, intervalMinutes, delegates) => call("PUT", `/api/agents/${agentId}/autonomy`, {
    enabled: true, objective, intervalMinutes, provider: "demo", connectionIds: [], confirmDataSharing: false, memoryEnabled: true, delegates });
  await call("POST", "/api/agents/customer-support/memories", { content: "Priority customers get a reply within one hour." });
  await work("finance-assistant", "", 60, []);
  await work("customer-support", [
    "Remember: Acme Ltd prefers email over phone.",
    "Keep the support inbox under control and draft replies to new customer emails.",
    "Ask Finance Assistant to check whether any refunds are overdue."
  ].join("\n"), 60, ["finance-assistant"]);
  await call("POST", "/api/goals", { agentId: "finance-assistant", title: "Quarterly supplier review",
    objective: "Review this quarter's suppliers and recommend which contracts to renew, renegotiate or end." });
  console.log("Demo agents are now working on their own (see Autonomy).");
}
console.log("Demo organization ready.");
JS
}

print_credentials() {
  require_env
  cat <<EOF

  AgentMaster demo:  http://127.0.0.1:$(env_value PORT)

  Administrator      $(env_value ADMIN_EMAIL)
                     $(env_value ADMIN_PASSWORD)
  Operations manager $(env_value DEMO_OPS_MANAGER_EMAIL)
                     $(env_value DEMO_OPS_MANAGER_PASSWORD)
  Finance manager    $(env_value DEMO_FINANCE_MANAGER_EMAIL)
                     $(env_value DEMO_FINANCE_MANAGER_PASSWORD)

  Credentials are stored privately in $ENV_FILE
  AI model:          $(llm_summary)

  Try it: open Autonomy to watch agents check in, remember, delegate and work
  through a goal; anything risky waits in the manager's Approvals queue.

EOF
}

llm_summary() {
  local name label summary=""
  if [[ -n "$(env_value OLLAMA_BASE_URL)" ]]; then
    summary="local Ollama $(env_value OLLAMA_MODEL) at $(env_value OLLAMA_BASE_URL) (no model charge)"
  fi
  for name in OPENAI ANTHROPIC; do
    if [[ "$name" == OPENAI ]]; then label=OpenAI; else label=Anthropic; fi
    [[ -n "$(env_value "${name}_API_KEY")" ]] && summary+="${summary:+, }live $label $(env_value "${name}_MODEL") (£$(env_value "${name}_INPUT_PRICE") in / £$(env_value "${name}_OUTPUT_PRICE") out per million tokens)"
  done
  echo "${summary:-free demo model only — run \"$0 llm\" to connect a model}"
}

# Rewrites the private env file with the given KEY VALUE pairs; an empty value removes the key.
update_env() {
  local -a pairs=("$@")
  local i pattern="" tmp
  for ((i = 0; i < ${#pairs[@]}; i += 2)); do pattern+="${pattern:+|}${pairs[i]}"; done
  tmp="$(mktemp "$DEMO_HOME/.demo.env.XXXXXX")"
  grep -Ev "^(${pattern})=" "$ENV_FILE" > "$tmp" || true
  for ((i = 0; i < ${#pairs[@]}; i += 2)); do
    [[ -n "${pairs[i + 1]}" ]] && printf "%s='%s'\n" "${pairs[i]}" "${pairs[i + 1]}" >> "$tmp"
  done
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

ask() { # ask VARIABLE "Prompt" [default] — skips the prompt when VARIABLE is already set
  local __name="$1" __prompt="$2" __default="${3:-}" __answer
  [[ -n "${!__name:-}" ]] && return 0
  [[ -t 0 ]] || fail "$__name is required when running non-interactively."
  read -r -p "$__prompt${__default:+ [$__default]}: " __answer
  printf -v "$__name" '%s' "${__answer:-$__default}"
}

# Confirms the key with the provider and warns if the model is not in the account's model list.
# The key is passed to curl on stdin so it never appears in the process list.
check_llm() {
  local provider="$1" key="$2" model="$3" url response status body
  if [[ "$provider" == openai ]]; then
    url="https://api.openai.com/v1/models"
    response="$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -sS -K - -w '\n%{http_code}' "$url" 2>/dev/null)" || response=$'\n000'
  else
    url="https://api.anthropic.com/v1/models?limit=1000"
    response="$(printf 'header = "x-api-key: %s"\nheader = "anthropic-version: 2023-06-01"\n' "$key" | curl -sS -K - -w '\n%{http_code}' "$url" 2>/dev/null)" || response=$'\n000'
  fi
  status="${response##*$'\n'}"; body="${response%$'\n'*}"
  case "$status" in
    200) ;;
    401|403) fail "The $provider API key was rejected. Check it and try again." ;;
    *) echo "Warning: could not verify the key with $provider (HTTP $status). Continuing." >&2; return 0 ;;
  esac
  say "API key accepted by $provider."
  if ! grep -Eq "\"id\": *\"$model\"" <<<"$body"; then
    echo "Warning: model '$model' is not in your account's model list (aliases may still work). Some available models:" >&2
    grep -Eo '"id": *"[^"]+"' <<<"$body" | sed -E 's/"id": *"([^"]+)"/  \1/' | grep -Ei 'gpt|claude' | head -n 8 >&2 || true
  fi
}

configure_llm() {
  require_env
  local provider="${DEMO_LLM_PROVIDER:-}" key="${DEMO_LLM_API_KEY:-}" model="${DEMO_LLM_MODEL:-}"
  local input="${DEMO_LLM_INPUT_PRICE:-}" output="${DEMO_LLM_OUTPUT_PRICE:-}" base_url="${DEMO_LLM_BASE_URL:-}" prefix default_model answer
  cat <<'EOF'

  Connect a model
  • OpenAI/Anthropic send requests and connected data to their cloud APIs and charge for usage.
  • Ollama runs locally; make sure its server is running and use demo data.
  • Cloud model prices are needed in GBP per million tokens (convert the provider's USD price).

EOF
  ask provider "Provider (openai/anthropic/ollama)" openai
  provider="$(tr '[:upper:]' '[:lower:]' <<<"$provider")"
  [[ "$provider" == openai || "$provider" == anthropic || "$provider" == ollama ]] || fail "Provider must be openai, anthropic or ollama."
  if [[ "$provider" == ollama ]]; then
    [[ -n "$(env_value OLLAMA_MODEL)" ]] && default_model="$(env_value OLLAMA_MODEL)" || default_model="qwen3:8b"
    ask model "Ollama model (download it first with ollama pull)" "$default_model"
    [[ "$model" =~ ^[A-Za-z0-9._:/-]{1,100}$ ]] || fail "Invalid model name."
    if [[ -t 0 ]]; then
      ask base_url "Ollama OpenAI-compatible base URL" "http://host.docker.internal:11434/v1"
    else
      [[ -n "$base_url" ]] || base_url="http://host.docker.internal:11434/v1"
    fi
    [[ "$base_url" =~ ^https?://[A-Za-z0-9._:-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?$ ]] || fail "Invalid Ollama base URL."
    update_env OLLAMA_BASE_URL "$base_url" OLLAMA_MODEL "$model"
    say "Saved. In the portal, open Playground and choose \"ollama\". Local model usage has no provider charge."
    return
  fi
  prefix="$(tr '[:lower:]' '[:upper:]' <<<"$provider")"
  if [[ "$provider" == openai ]]; then default_model="gpt-4o-mini"; else default_model="claude-3-5-haiku-latest"; fi
  [[ -n "$(env_value "${prefix}_MODEL")" ]] && default_model="$(env_value "${prefix}_MODEL")"
  if [[ -z "$key" ]]; then
    [[ -t 0 ]] || fail "DEMO_LLM_API_KEY is required when running non-interactively."
    read -r -s -p "$provider API key (hidden): " key; echo
  fi
  [[ "$key" =~ ^[A-Za-z0-9_-]{20,}$ && ${#key} -le 300 ]] || fail "That does not look like a valid API key."
  ask model "Model" "$default_model"
  [[ "$model" =~ ^[A-Za-z0-9._:/-]{1,100}$ ]] || fail "Invalid model name."
  ask input "Input price, £ per million tokens" "$(env_value "${prefix}_INPUT_PRICE")"
  ask output "Output price, £ per million tokens" "$(env_value "${prefix}_OUTPUT_PRICE")"
  for answer in "$input" "$output"; do
    [[ "$answer" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk "BEGIN { exit !($answer > 0) }" || fail "Prices must be positive numbers, e.g. 0.12"
  done
  check_llm "$provider" "$key" "$model"
  update_env "${prefix}_API_KEY" "$key" "${prefix}_MODEL" "$model" "${prefix}_INPUT_PRICE" "$input" "${prefix}_OUTPUT_PRICE" "$output"
  say "Saved. In the portal, open Playground and choose \"$provider\" as the provider to use the real model."
}

restart_if_running() {
  if compose ps --status running --services 2>/dev/null | grep -qx app; then
    say "Rebuilding and restarting the application with the new model settings…"
    compose up -d --build app
    wait_until_ready
  else
    say "The demo is not running; the settings apply on the next '$0 up'."
  fi
}

case "$COMMAND" in
  up)
    require_tools
    fresh=false
    if create_env; then fresh=true; say "Created private demo settings in $ENV_FILE"; fi
    $CONFIGURE_LLM && configure_llm
    port_in_use "$(env_value PORT)" && fail "Port $(env_value PORT) is in use. Re-run with DEMO_PORT=<free port> after '$0 reset', or free the port."
    say "Building and starting the demo (first run downloads images and can take a few minutes)…"
    compose up -d --build
    wait_until_ready
    seed_demo_data || { $fresh && fail "Could not load demo organization."; echo "Note: demo organization was not refreshed." >&2; }
    print_credentials
    $OPEN_BROWSER && command -v open >/dev/null 2>&1 && open "http://127.0.0.1:$(env_value PORT)"
    ;;
  status) require_tools; require_env; compose ps ;;
  logs) require_tools; require_env; compose logs -f --tail 100 ;;
  credentials) print_credentials ;;
  llm) require_tools; require_env; configure_llm; restart_if_running ;;
  llm-off)
    require_tools; require_env
    update_env OPENAI_API_KEY "" OPENAI_MODEL "" OPENAI_INPUT_PRICE "" OPENAI_OUTPUT_PRICE "" \
      ANTHROPIC_API_KEY "" ANTHROPIC_MODEL "" ANTHROPIC_INPUT_PRICE "" ANTHROPIC_OUTPUT_PRICE "" \
      OLLAMA_BASE_URL "" OLLAMA_MODEL ""
    say "Model settings removed; only the free demo model is available."
    restart_if_running
    ;;
  down) require_tools; require_env; compose down; say "Stopped. Data is kept; run '$0 up' to resume." ;;
  reset)
    require_tools
    if [[ -f "$ENV_FILE" ]]; then
      read -r -p "Delete the demo database and generated credentials? [y/N] " answer
      [[ "$answer" =~ ^[Yy]$ ]] || { echo "Cancelled."; exit 0; }
      compose down -v --remove-orphans
      rm -f "$ENV_FILE"
    fi
    say "Demo removed. Sample files remain in $DEMO_HOME."
    ;;
esac
