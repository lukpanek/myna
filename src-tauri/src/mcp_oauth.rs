//! Sign-in to a remote MCP server (OAuth 2.1 as in the MCP authorization spec), run on the
//! owner's machine so the agent service needs no public callback URL.
//!
//! Discovery (protected resource metadata → authorization server metadata), dynamic client
//! registration, PKCE, the browser with a loopback redirect (`http://127.0.0.1:<port>/callback`),
//! then the code exchange. The tokens go back to the web side, which hands them to the agent
//! service in an encrypted control request; the service refreshes them from then on.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Url};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// How long the owner has to finish signing in.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

static CANCEL: Mutex<Option<tokio::sync::oneshot::Sender<()>>> = Mutex::new(None);

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
  /// The server answers without credentials.
  None,
  Oauth {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    token_endpoint: String,
    client_id: String,
    client_secret: Option<String>,
    resource: String,
  },
}

/// Errors as `code` or `code: detail`; the web side translates the code.
pub(crate) fn fail(code: &str, detail: impl std::fmt::Display) -> String {
  format!("{code}: {detail}")
}

#[tauri::command]
pub fn mcp_oauth_cancel() {
  if let Some(cancel) = CANCEL.lock().unwrap().take() {
    let _ = cancel.send(());
  }
}

/// Signs in to the MCP server at `server_url`. `page_title` / `page_text` are shown in the
/// browser tab after the redirect (localized by the caller).
#[tauri::command]
pub async fn mcp_oauth(
  app: AppHandle,
  server_url: String,
  page_title: String,
  page_text: String,
) -> Result<Outcome, String> {
  let server = Url::parse(server_url.trim()).map_err(|e| fail("bad_url", e))?;
  let http = reqwest::Client::builder()
    .timeout(Duration::from_secs(20))
    .user_agent(concat!("Myna/", env!("CARGO_PKG_VERSION")))
    .build()
    .map_err(|e| fail("network", e))?;

  let Some(challenge) = probe(&http, &server).await? else {
    return Ok(Outcome::None);
  };
  let resource_meta = resource_metadata(&http, &server, challenge.as_deref()).await;
  let resource = resource_meta
    .as_ref()
    .and_then(|m| m["resource"].as_str())
    .unwrap_or(server.as_str())
    .to_owned();
  let issuer = resource_meta
    .as_ref()
    .and_then(|m| m["authorization_servers"][0].as_str())
    .and_then(|s| Url::parse(s).ok())
    .unwrap_or_else(|| origin(&server));
  let scopes: Vec<String> = resource_meta
    .as_ref()
    .and_then(|m| m["scopes_supported"].as_array())
    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
    .unwrap_or_default();
  let meta = auth_server_metadata(&http, &issuer).await;
  let endpoint = |key: &str, fallback: &str| -> Option<String> {
    meta
      .as_ref()
      .and_then(|m| m[key].as_str().map(str::to_owned))
      .or_else(|| meta.is_none().then(|| origin(&issuer).join(fallback).ok().map(|u| u.to_string())).flatten())
  };
  let authorize = endpoint("authorization_endpoint", "/authorize").ok_or_else(|| fail("no_oauth", "no authorization endpoint"))?;
  let token_endpoint = endpoint("token_endpoint", "/token").ok_or_else(|| fail("no_oauth", "no token endpoint"))?;
  let register = endpoint("registration_endpoint", "/register").ok_or_else(|| fail("no_registration", "-"))?;

  let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| fail("network", e))?;
  let port = listener.local_addr().map_err(|e| fail("network", e))?.port();
  let redirect = format!("http://127.0.0.1:{port}/callback");

  let registration = http
    .post(&register)
    .json(&json!({
      "client_name": "Myna",
      "redirect_uris": [redirect],
      "grant_types": ["authorization_code", "refresh_token"],
      "response_types": ["code"],
      "token_endpoint_auth_method": "none",
    }))
    .send()
    .await
    .map_err(|e| fail("network", e))?;
  if !registration.status().is_success() {
    let status = registration.status();
    let text = registration.text().await.unwrap_or_default();
    return Err(fail("no_registration", format!("{status} {}", text.chars().take(200).collect::<String>())));
  }
  let registration: Value = read_json(registration).await?;
  let client_id = registration["client_id"].as_str().ok_or_else(|| fail("no_registration", "no client_id"))?.to_owned();
  let client_secret = registration["client_secret"].as_str().map(str::to_owned);

  let verifier = random_token(32)?;
  let code_challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
  let state = random_token(16)?;
  let mut url = Url::parse(&authorize).map_err(|e| fail("no_oauth", e))?;
  {
    let mut q = url.query_pairs_mut();
    q.append_pair("response_type", "code")
      .append_pair("client_id", &client_id)
      .append_pair("redirect_uri", &redirect)
      .append_pair("code_challenge", &code_challenge)
      .append_pair("code_challenge_method", "S256")
      .append_pair("state", &state)
      .append_pair("resource", &resource);
    if !scopes.is_empty() {
      q.append_pair("scope", &scopes.join(" "));
    }
  }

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
  let code = code?;

  let mut form = vec![
    ("grant_type", "authorization_code".to_owned()),
    ("code", code),
    ("redirect_uri", redirect),
    ("client_id", client_id.clone()),
    ("code_verifier", verifier),
    ("resource", resource.clone()),
  ];
  if let Some(secret) = &client_secret {
    form.push(("client_secret", secret.clone()));
  }
  let response = http
    .post(&token_endpoint)
    .header("Accept", "application/json")
    .form(&form)
    .send()
    .await
    .map_err(|e| fail("network", e))?;
  if !response.status().is_success() {
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    return Err(fail("token", format!("{status} {}", text.chars().take(200).collect::<String>())));
  }
  let tokens: Value = read_json(response).await?;
  let access_token = tokens["access_token"].as_str().ok_or_else(|| fail("token", "no access_token"))?.to_owned();
  Ok(Outcome::Oauth {
    access_token,
    refresh_token: tokens["refresh_token"].as_str().map(str::to_owned),
    expires_in: tokens["expires_in"].as_i64(),
    token_endpoint,
    client_id,
    client_secret,
    resource,
  })
}

/// `None` when the server works without credentials; else the `WWW-Authenticate` header of its
/// 401 (may be empty).
async fn probe(http: &reqwest::Client, server: &Url) -> Result<Option<Option<String>>, String> {
  let body = json!({
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "myna", "version": env!("CARGO_PKG_VERSION") } },
  });
  let response = http
    .post(server.as_str())
    .header("Accept", "application/json, text/event-stream")
    .json(&body)
    .send()
    .await
    .map_err(|e| fail("network", e))?;
  let status = response.status();
  if status.is_success() {
    return Ok(None);
  }
  if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
    let header = response
      .headers()
      .get(reqwest::header::WWW_AUTHENTICATE)
      .and_then(|v| v.to_str().ok())
      .map(str::to_owned);
    return Ok(Some(header));
  }
  Err(fail("not_mcp", status))
}

/// Protected resource metadata (RFC 9728): from the 401 challenge, else the well-known URLs.
async fn resource_metadata(http: &reqwest::Client, server: &Url, challenge: Option<&str>) -> Option<Value> {
  let mut candidates = Vec::new();
  if let Some(url) = challenge.and_then(|c| auth_param(c, "resource_metadata")) {
    candidates.push(url);
  }
  let path = server.path().trim_end_matches('/');
  let base = origin(server);
  if !path.is_empty() {
    candidates.push(format!("{}.well-known/oauth-protected-resource{path}", base));
  }
  candidates.push(format!("{}.well-known/oauth-protected-resource", base));
  for url in candidates {
    if let Some(meta) = get_json(http, &url).await {
      if meta["authorization_servers"].is_array() {
        return Some(meta);
      }
    }
  }
  None
}

/// Authorization server metadata (RFC 8414, then OpenID discovery).
async fn auth_server_metadata(http: &reqwest::Client, issuer: &Url) -> Option<Value> {
  let base = origin(issuer);
  let path = issuer.path().trim_end_matches('/');
  let candidates = if path.is_empty() {
    vec![
      format!("{base}.well-known/oauth-authorization-server"),
      format!("{base}.well-known/openid-configuration"),
    ]
  } else {
    vec![
      format!("{base}.well-known/oauth-authorization-server{path}"),
      format!("{base}.well-known/openid-configuration{path}"),
      format!("{}{path}/.well-known/openid-configuration", base.as_str().trim_end_matches('/')),
    ]
  };
  for url in candidates {
    if let Some(meta) = get_json(http, &url).await {
      if meta["authorization_endpoint"].is_string() && meta["token_endpoint"].is_string() {
        return Some(meta);
      }
    }
  }
  None
}

async fn get_json(http: &reqwest::Client, url: &str) -> Option<Value> {
  let response = http.get(url).header("Accept", "application/json").send().await.ok()?;
  if !response.status().is_success() {
    return None;
  }
  serde_json::from_str(&response.text().await.ok()?).ok()
}

async fn read_json(response: reqwest::Response) -> Result<Value, String> {
  let text = response.text().await.map_err(|e| fail("network", e))?;
  serde_json::from_str(&text).map_err(|e| fail("token", e))
}

/// `https://host:port/` of a URL.
fn origin(url: &Url) -> Url {
  let mut out = url.clone();
  out.set_path("/");
  out.set_query(None);
  out.set_fragment(None);
  out
}

/// A parameter of a `WWW-Authenticate: Bearer a="…", b="…"` header.
fn auth_param(header: &str, key: &str) -> Option<String> {
  let start = header.find(&format!("{key}="))? + key.len() + 1;
  let rest = &header[start..];
  let value = match rest.strip_prefix('"') {
    Some(quoted) => &quoted[..quoted.find('"')?],
    None => rest.split([',', ' ']).next()?,
  };
  Some(value.to_owned())
}

fn random_token(bytes: usize) -> Result<String, String> {
  let mut buf = vec![0u8; bytes];
  getrandom::fill(&mut buf).map_err(|e| fail("network", e))?;
  Ok(URL_SAFE_NO_PAD.encode(buf))
}

pub(crate) fn done_page(title: &str, text: &str) -> String {
  let escape = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
  format!(
    "<!doctype html><meta charset=utf-8><title>{t}</title>\
     <body style=\"font:15px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#333\">\
     <div style=\"text-align:center\"><h2>{t}</h2><p>{x}</p></div>",
    t = escape(title),
    x = escape(text),
  )
}

/// Serves the loopback redirect until the right `state` arrives; returns the code.
pub(crate) async fn wait_for_code(listener: &TcpListener, state: &str, page: &str) -> Result<String, String> {
  loop {
    let (mut socket, _) = listener.accept().await.map_err(|e| fail("network", e))?;
    let mut buf = vec![0u8; 8192];
    let n = match tokio::time::timeout(Duration::from_secs(5), socket.read(&mut buf)).await {
      Ok(Ok(n)) => n,
      _ => continue,
    };
    let request = String::from_utf8_lossy(&buf[..n]);
    let target = request.lines().next().and_then(|l| l.split(' ').nth(1)).unwrap_or("/");
    let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else { continue };
    if url.path() != "/callback" {
      let _ = socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
      continue;
    }
    let param = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    let response = format!(
      "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
      page.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
    let _ = socket.shutdown().await;
    if param("state").as_deref() != Some(state) {
      continue;
    }
    if let Some(error) = param("error") {
      return Err(fail("denied", param("error_description").unwrap_or(error)));
    }
    if let Some(code) = param("code") {
      return Ok(code);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn reads_www_authenticate() {
    let header = r#"Bearer error="invalid_token", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource""#;
    assert_eq!(
      auth_param(header, "resource_metadata").as_deref(),
      Some("https://mcp.example.com/.well-known/oauth-protected-resource")
    );
    assert_eq!(auth_param("Bearer realm=x, scope=y", "scope").as_deref(), Some("y"));
  }
}
