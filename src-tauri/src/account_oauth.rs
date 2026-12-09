//! Browser sign-in to the owner's Google / Microsoft / Slack account for the agent service.
//!
//! Unlike MCP servers (mcp_oauth.rs), the OAuth app and the PKCE verifier live in the agent
//! service (its agent.toml), so Myna ships no client ids and never sees a token. Myna only
//! provides the loopback redirect on the owner's machine:
//!
//! 1. `account_oauth_listen` binds `127.0.0.1:<port>` and returns the redirect URI;
//! 2. the web side asks the service (`oauth_start`) for the authorization URL;
//! 3. `account_oauth_wait` opens it in the browser and returns the `code` from the redirect,
//!    which the web side passes to the service (`oauth_finish`).

use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Url};
use tauri_plugin_opener::OpenerExt;
use tokio::net::TcpListener;

use crate::mcp_oauth::{done_page, fail, wait_for_code};

/// How long the owner has to finish signing in.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

static LISTENER: Mutex<Option<TcpListener>> = Mutex::new(None);
static CANCEL: Mutex<Option<tokio::sync::oneshot::Sender<()>>> = Mutex::new(None);

/// Starts listening for the redirect and returns its URI. `host` is what the provider has
/// registered: `127.0.0.1` (Google) or `localhost` (Microsoft, Slack); the listener is on
/// 127.0.0.1. `port`: the one port the provider accepts (Slack); any free one otherwise.
#[tauri::command]
pub async fn account_oauth_listen(host: String, port: Option<u16>) -> Result<String, String> {
  account_oauth_cancel();
  let host = if host == "localhost" { "localhost" } else { "127.0.0.1" };
  let listener = TcpListener::bind(("127.0.0.1", port.unwrap_or(0))).await.map_err(|e| fail("network", e))?;
  let port = listener.local_addr().map_err(|e| fail("network", e))?.port();
  *LISTENER.lock().unwrap() = Some(listener);
  Ok(format!("http://{host}:{port}/callback"))
}

/// Opens `auth_url` and waits for the redirect carrying `state`; returns the authorization code.
/// `page_title` / `page_text` are shown in the browser tab afterwards (localized by the caller).
#[tauri::command]
pub async fn account_oauth_wait(
  app: AppHandle,
  auth_url: String,
  state: String,
  page_title: String,
  page_text: String,
) -> Result<String, String> {
  let url = Url::parse(&auth_url).map_err(|e| fail("bad_url", e))?;
  if url.scheme() != "https" {
    return Err(fail("bad_url", "not https"));
  }
  let listener = LISTENER.lock().unwrap().take().ok_or_else(|| fail("cancelled", "no listener"))?;
  let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
  if let Some(old) = CANCEL.lock().unwrap().replace(cancel_tx) {
    let _ = old.send(());
  }
  app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| fail("browser", e))?;

  let page = done_page(&page_title, &page_text);
  let code = tokio::select! {
    result = wait_for_code(&listener, &state, &page) => result,
    _ = cancel_rx => Err(fail("cancelled", "-")),
    _ = tokio::time::sleep(SIGN_IN_TIMEOUT) => Err(fail("timeout", "-")),
  };
  CANCEL.lock().unwrap().take();
  code
}

/// Stops a sign-in in progress (or drops a listener that was never waited on).
#[tauri::command]
pub fn account_oauth_cancel() {
  LISTENER.lock().unwrap().take();
  if let Some(cancel) = CANCEL.lock().unwrap().take() {
    let _ = cancel.send(());
  }
}
