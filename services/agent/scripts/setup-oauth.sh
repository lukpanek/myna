#!/usr/bin/env bash
# Registers the OAuth apps the agent service signs in with and writes them to agent.toml / .env.
#
#   scripts/setup-oauth.sh microsoft [--org] [--tenant T]
#                                              Entra app via the Azure CLI (fully automatic);
#                                              --tenant: register it in that tenant (signs in there)
#   scripts/setup-oauth.sh google [PROJECT_ID] Google Cloud: a guided walk through the console
#                                              (Google has no API for OAuth desktop clients)
#   scripts/setup-oauth.sh slack               Slack app from a manifest (opens prefilled in the browser)
#
# Run from services/agent (or pass AGENT_DIR). See agent.example.toml for what the apps need.
set -euo pipefail

DIR="${AGENT_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
TOML="$DIR/agent.toml"
ENV_FILE="$DIR/.env"
APP_NAME="Myna Agents"
GRAPH=00000003-0000-0000-c000-000000000000

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
open_url() { echo "  $1"; command -v open >/dev/null && open "$1" || true; }
pause() { read -r -p "  ↳ $1 [Enter] " _; }

# Sets `key = "value"` in the [section] of agent.toml, adding the section when missing.
toml_set() {
  local section=$1 key=$2 value=$3
  [ -f "$TOML" ] || die "missing $TOML (copy agent.example.toml first)"
  python3 - "$TOML" "$section" "$key" "$value" <<'PY'
import re, sys
path, section, key, value = sys.argv[1:]
text = open(path).read()
line = f'{key} = "{value}"'
header = re.search(rf'^\[{re.escape(section)}\][ \t]*$', text, re.M)
if not header:
    text = text.rstrip('\n') + f'\n\n[{section}]\n{line}\n'
else:
    start = header.end()
    nxt = re.search(r'^\[', text[start:], re.M)
    end = start + nxt.start() if nxt else len(text)
    body = text[start:end]
    pattern = rf'^{re.escape(key)}\s*=.*$'
    body = re.sub(pattern, line, body, count=1, flags=re.M) if re.search(pattern, body, re.M) else '\n' + line + body
    text = text[:start] + body + text[end:]
open(path, 'w').write(text)
PY
}

# Sets KEY=value in .env (created with mode 0600).
env_set() {
  local key=$1 value=$2
  touch "$ENV_FILE" && chmod 600 "$ENV_FILE"
  python3 - "$ENV_FILE" "$key" "$value" <<'PY'
import re, sys
path, key, value = sys.argv[1:]
text = open(path).read()
pattern = rf'^#?\s*{re.escape(key)}=.*$'
line = f'{key}={value}'
text = re.sub(pattern, line, text, count=1, flags=re.M) if re.search(pattern, text, re.M) else text.rstrip('\n') + ('\n' if text else '') + line + '\n'
open(path, 'w').write(text)
PY
}

microsoft() {
  local audience=AzureADandPersonalMicrosoftAccount tenant=common login_tenant=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --org) audience=AzureADMyOrg; tenant="" ;;
      --tenant) login_tenant=${2:?--tenant needs a tenant id or domain}; shift ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done

  command -v az >/dev/null || die "Azure CLI is missing: brew install azure-cli"
  command -v jq >/dev/null || die "jq is missing: brew install jq"
  if [ -n "$login_tenant" ]; then
    say "Signing in to Azure, tenant ${login_tenant}…"
    az login --tenant "$login_tenant" --allow-no-subscriptions >/dev/null
  elif ! az account show >/dev/null 2>&1; then
    say "Signing in to Azure (a work/school account, or a personal one with an Entra tenant)…"
    az login --allow-no-subscriptions >/dev/null
  fi
  [ -n "$tenant" ] || tenant=$(az account show --query tenantId -o tsv)

  say "Looking up the Microsoft Graph permissions…"
  local scopes access
  scopes=$(az ad sp show --id "$GRAPH" --query oauth2PermissionScopes -o json)
  access=$(jq -c '[.[] | select(.value as $v | ["openid","email","profile","offline_access","User.Read","Mail.Read","Mail.Send","Calendars.ReadWrite"] | index($v)) | {id, type: "Scope"}]' <<<"$scopes")
  [ "$(jq length <<<"$access")" = 8 ] || die "could not find all Graph permissions"

  local existing
  existing=$(az ad app list --display-name "$APP_NAME" --query '[0].appId' -o tsv 2>/dev/null || true)
  if [ -n "$existing" ]; then
    say "An app called \"$APP_NAME\" already exists ($existing); using it."
    echo "  Delete it in Entra (App registrations) and run again for a fresh one."
    toml_set microsoft client_id "$existing"
    toml_set microsoft tenant "$tenant"
    # Mobile Myna signs in through its app scheme; make sure the redirect is registered too.
    local object
    object=$(az ad app show --id "$existing" --query id -o tsv)
    az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/applications/$object" \
      --headers Content-Type=application/json \
      --body '{"publicClient":{"redirectUris":["http://localhost/callback","myna://oauth/microsoft"]}}' >/dev/null ||
      echo "  Could not add the mobile redirect myna://oauth/microsoft; add it in Entra → Authentication."
    toml_set microsoft mobile_redirect_uri "myna://oauth/microsoft"
    return
  fi

  say "Creating the app registration…"
  local body app
  body=$(jq -n --arg name "$APP_NAME" --arg audience "$audience" --arg graph "$GRAPH" --argjson access "$access" '{
    displayName: $name,
    signInAudience: $audience,
    isFallbackPublicClient: true,
    api: { requestedAccessTokenVersion: 2 },
    publicClient: { redirectUris: ["http://localhost/callback", "myna://oauth/microsoft"] },
    requiredResourceAccess: [{ resourceAppId: $graph, resourceAccess: $access }]
  }')
  app=$(az rest --method POST --uri https://graph.microsoft.com/v1.0/applications \
    --headers Content-Type=application/json --body "$body") ||
    die "Entra refused to create the app. Your organization may not let users register apps; ask its admin, or use a personal Azure tenant."
  local app_id
  app_id=$(jq -r .appId <<<"$app")

  toml_set microsoft client_id "$app_id"
  toml_set microsoft tenant "$tenant"
  toml_set microsoft mobile_redirect_uri "myna://oauth/microsoft"
  say "Done: [microsoft] client_id = $app_id, tenant = $tenant written to agent.toml."
  echo "  No client secret needed. In a work tenant the admin may have to consent to Mail.* and Calendars.*."
}

google() {
  local project=${1:-}
  say "Google Cloud setup (about 3 minutes). Each step opens in the browser."

  if [ -z "$project" ]; then
    if command -v gcloud >/dev/null; then
      project="myna-agents-$RANDOM"
      say "Creating project ${project}…"
      gcloud projects create "$project" --name="$APP_NAME"
    else
      say "1/4  Create a project (any name, e.g. \"Myna Agents\"):"
      open_url "https://console.cloud.google.com/projectcreate"
      read -r -p "  ↳ Project ID (shown under the name, e.g. myna-agents-123456): " project
    fi
  fi
  [ -n "$project" ] || die "no project id"

  if command -v gcloud >/dev/null; then
    say "Enabling Gmail and Calendar APIs…"
    gcloud services enable gmail.googleapis.com calendar-json.googleapis.com --project "$project"
  else
    say "2/4  Enable the Gmail and Calendar APIs (one click: Enable):"
    open_url "https://console.cloud.google.com/flows/enableapi?apiid=gmail.googleapis.com,calendar-json.googleapis.com&project=$project"
    pause "enabled?"
  fi

  say "3/4  Consent screen: Get started → app name \"$APP_NAME\", your e-mail, Audience: External."
  echo "     Then Audience → Publish app (\"In production\"); in Testing the sign-in dies after 7 days."
  echo "     Data access (scopes) can stay empty; you will see an \"unverified app\" warning once."
  open_url "https://console.cloud.google.com/auth/overview?project=$project"
  pause "consent screen done and app published?"

  say "4/4  Create an OAuth client: Application type \"Desktop app\", name \"$APP_NAME\"."
  open_url "https://console.cloud.google.com/auth/clients/create?project=$project"
  local client_id secret
  read -r -p "  ↳ Client ID: " client_id
  read -r -s -p "  ↳ Client secret (hidden): " secret; echo
  [[ "$client_id" == *.apps.googleusercontent.com ]] || die "that does not look like a Google client id"
  [ -n "$secret" ] || die "empty client secret"

  toml_set google client_id "$client_id"
  toml_set google client_secret_env GOOGLE_CLIENT_SECRET
  env_set GOOGLE_CLIENT_SECRET "$secret"
  say "Done: [google] written to agent.toml, GOOGLE_CLIENT_SECRET to .env."
  echo "  On a server put GOOGLE_CLIENT_SECRET into its environment (Dokploy → Environment) instead."

  say "Optional: sign-in from mobile Myna needs a second client of type \"iOS\" (bundle ID app.myna.ios)."
  open_url "https://console.cloud.google.com/auth/clients/create?project=$project"
  local ios_id
  read -r -p "  ↳ iOS client ID (Enter to skip): " ios_id
  if [ -n "$ios_id" ]; then
    [[ "$ios_id" == *.apps.googleusercontent.com ]] || die "that does not look like a Google client id"
    toml_set google mobile_client_id "$ios_id"
    echo "  [google] mobile_client_id written; mobile Myna redirects to com.googleusercontent.apps.${ios_id%.apps.googleusercontent.com}:/oauth2redirect"
  fi
}

slack() {
  local redirect="http://localhost:53682/callback"
  command -v jq >/dev/null || die "jq is missing: brew install jq"
  # A user-token app with PKCE: no client secret, no bot. Scopes as in accounts.rs (Provider::Slack).
  local manifest
  manifest=$(jq -cn --arg name "$APP_NAME" --arg redirect "$redirect" '{
    display_information: { name: $name, description: "Personal AI agents in Myna" },
    oauth_config: {
      redirect_urls: [$redirect],
      scopes: { user: ["channels:read","channels:history","groups:read","groups:history","im:read","im:history",
                       "mpim:read","mpim:history","users:read","search:read","chat:write"] },
      pkce_enabled: true
    },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false }
  }')
  say "1/2  Create the Slack app from a manifest: pick the workspace you want the agents in → Next → Create."
  open_url "https://api.slack.com/apps?new_app=1&manifest_json=$(jq -rn --arg m "$manifest" '$m|@uri')"
  echo "     If the form comes up empty, choose \"From a manifest\" and paste:"
  echo "$manifest" | jq .
  pause "app created?"
  say "2/2  In the app: OAuth & Permissions → check that PKCE is turned on (Opt in, if not)."
  echo "     Then Basic Information → App Credentials → Client ID."
  local client_id
  read -r -p "  ↳ Client ID (e.g. 1234567890.1234567890123): " client_id
  [[ "$client_id" =~ ^[0-9]+\.[0-9]+$ ]] || die "that does not look like a Slack client id"
  toml_set slack client_id "$client_id"
  toml_set slack redirect_uri "$redirect"
  say "Done: [slack] written to agent.toml (no secret: PKCE)."
  echo "  Other workspaces: Manage Distribution → Activate Public Distribution (no App Directory listing needed),"
  echo "  or create one app per workspace. Workspaces that require app approval ask their admin on sign-in."
}

case "${1:-}" in
  microsoft) shift; microsoft "$@" ;;
  google) shift; google "$@" ;;
  slack) shift; slack "$@" ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
say "Restart the agent service, then sign in in Myna: Settings → Connections → Accounts."
