//! `favicon://` protocol: site icons for links in messages, with a disk cache.
//!
//!   favicon://localhost/{host}
//!
//! The webview cannot load many icons straight from the site: Meta (Instagram, Facebook…) sends
//! `Cross-Origin-Resource-Policy: same-origin`, and plenty of sites only declare the icon in
//! `<link rel="icon">`. Here we try `/favicon.ico`, then the icon the home page links to.
//! Misses are remembered for a day, so a site without an icon is not asked on every render.

use std::{
  collections::HashMap,
  fs,
  net::IpAddr,
  path::{Path, PathBuf},
  sync::{Arc, Mutex, OnceLock, Weak},
  time::{Duration, SystemTime},
};

use sha2::{Digest, Sha256};
use tauri::{
  http::{header, Request, Response, StatusCode},
  AppHandle, Manager, Runtime,
};

pub const SCHEME: &str = "favicon";

const TIMEOUT: Duration = Duration::from_secs(8);
const MAX_ICON_BYTES: usize = 512 * 1024;
const MAX_HTML_BYTES: usize = 512 * 1024;
const HIT_TTL: Duration = Duration::from_secs(7 * 24 * 3600);
const MISS_TTL: Duration = Duration::from_secs(24 * 3600);
// Some sites answer a non-browser client with a bot wall instead of their home page.
const USER_AGENT: &str =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

pub struct FaviconState {
  client: reqwest::Client,
  cache_dir: OnceLock<PathBuf>,
  inflight: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
}

impl Default for FaviconState {
  fn default() -> Self {
    let client = reqwest::Client::builder()
      .user_agent(USER_AGENT)
      .timeout(TIMEOUT)
      .build()
      .unwrap_or_default();
    Self { client, cache_dir: OnceLock::new(), inflight: Mutex::new(HashMap::new()) }
  }
}

impl FaviconState {
  /// One lock per host, so a message with the same link twice fetches it once.
  fn gate(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, gate| gate.strong_count() > 0);
    if let Some(gate) = map.get(key).and_then(Weak::upgrade) {
      return gate;
    }
    let gate = Arc::new(tokio::sync::Mutex::new(()));
    map.insert(key.to_owned(), Arc::downgrade(&gate));
    gate
  }
}

pub fn init<R: Runtime>(app: &AppHandle<R>) {
  let Ok(dir) = app.path().app_cache_dir().map(|d| d.join("favicons")) else { return };
  if fs::create_dir_all(&dir).is_ok() {
    let _ = app.state::<FaviconState>().cache_dir.set(dir);
  }
}

pub fn handle<R: Runtime>(app: AppHandle<R>, request: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
  tauri::async_runtime::spawn(async move {
    let host = request.uri().path().trim_start_matches('/').to_ascii_lowercase();
    let response = if !valid_host(&host) {
      empty(StatusCode::BAD_REQUEST)
    } else {
      match icon(&app.state::<FaviconState>(), &host).await {
        Some((body, content_type)) => {
          let mut response = Response::new(body);
          let headers = response.headers_mut();
          if let Ok(value) = header::HeaderValue::from_str(&content_type) {
            headers.insert(header::CONTENT_TYPE, value);
          }
          headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("max-age=86400"));
          headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, header::HeaderValue::from_static("*"));
          response
        }
        None => empty(StatusCode::NOT_FOUND),
      }
    };
    responder.respond(response);
  });
}

/// Public host names only: no IP literals of the local network, no `localhost`.
fn valid_host(host: &str) -> bool {
  if host.is_empty() || host.len() > 253 {
    return false;
  }
  if !host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')) {
    return false;
  }
  // `[v6]:port` or `name:port`, as `URL.host` gives it.
  let name = match host.strip_prefix('[') {
    Some(rest) => rest.split(']').next().unwrap_or(""),
    None => host.split(':').next().unwrap_or(""),
  };
  if name == "localhost" || name.ends_with(".localhost") || name.ends_with(".local") {
    return false;
  }
  match name.parse::<IpAddr>() {
    Ok(IpAddr::V4(ip)) => !(ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified()),
    Ok(IpAddr::V6(ip)) => !(ip.is_loopback() || ip.is_unspecified() || (ip.segments()[0] & 0xfe00) == 0xfc00),
    Err(_) => name.contains('.'),
  }
}

async fn icon(state: &FaviconState, host: &str) -> Option<(Vec<u8>, String)> {
  let dir = state.cache_dir.get();
  let gate = state.gate(host);
  let _guard = gate.lock().await;

  let hash = hex::encode(Sha256::digest(host.as_bytes()));
  let paths = dir.map(|d| (d.join(&hash), d.join(format!("{hash}.type")), d.join(format!("{hash}.none"))));
  if let Some((body, sidecar, miss)) = &paths {
    if fresh(miss, MISS_TTL) {
      return None;
    }
    if fresh(body, HIT_TTL) {
      if let (Ok(bytes), Ok(content_type)) = (fs::read(body), fs::read_to_string(sidecar)) {
        return Some((bytes, content_type));
      }
    }
  }

  let found = fetch(state, host).await;
  if let Some((body, sidecar, miss)) = &paths {
    match &found {
      Some((bytes, content_type)) => {
        let _ = fs::write(sidecar, content_type);
        let _ = fs::write(body, bytes);
        let _ = fs::remove_file(miss);
      }
      None => {
        let _ = fs::write(miss, b"");
      }
    }
  }
  found
}

fn fresh(path: &Path, ttl: Duration) -> bool {
  fs::metadata(path)
    .and_then(|m| m.modified())
    .ok()
    .and_then(|at| SystemTime::now().duration_since(at).ok())
    .is_some_and(|age| age < ttl)
}

async fn fetch(state: &FaviconState, host: &str) -> Option<(Vec<u8>, String)> {
  if let Some(icon) = fetch_image(state, &format!("https://{host}/favicon.ico")).await {
    return Some(icon);
  }
  let response = state.client.get(format!("https://{host}/")).send().await.ok()?;
  if !response.status().is_success() {
    return None;
  }
  let base = response.url().clone();
  let html = read_capped(response, MAX_HTML_BYTES).await?;
  for href in icon_links(&String::from_utf8_lossy(&html)) {
    let Ok(url) = base.join(&href) else { continue };
    if url.scheme() != "https" && url.scheme() != "http" {
      continue;
    }
    if let Some(icon) = fetch_image(state, url.as_str()).await {
      return Some(icon);
    }
  }
  None
}

async fn fetch_image(state: &FaviconState, url: &str) -> Option<(Vec<u8>, String)> {
  let response = state.client.get(url).send().await.ok()?;
  if !response.status().is_success() {
    return None;
  }
  let declared = response
    .headers()
    .get(reqwest::header::CONTENT_TYPE)
    .and_then(|v| v.to_str().ok())
    .map(|v| v.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
    .unwrap_or_default();
  let bytes = read_capped(response, MAX_ICON_BYTES).await?;
  // Servers often send `/favicon.ico` as text/plain or octet-stream, or an HTML error page with 200.
  let content_type = sniff(&bytes).map(str::to_owned).or_else(|| {
    (declared.starts_with("image/") && declared != "image/svg+xml").then_some(declared)
  })?;
  Some((bytes, content_type))
}

fn sniff(bytes: &[u8]) -> Option<&'static str> {
  if bytes.starts_with(&[0, 0, 1, 0]) {
    return Some("image/x-icon");
  }
  if bytes.starts_with(b"\x89PNG") {
    return Some("image/png");
  }
  if bytes.starts_with(b"GIF8") {
    return Some("image/gif");
  }
  if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
    return Some("image/jpeg");
  }
  if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
    return Some("image/webp");
  }
  let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]).to_ascii_lowercase();
  let head = head.trim_start_matches('\u{feff}').trim_start();
  if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
    return Some("image/svg+xml");
  }
  None
}

async fn read_capped(mut response: reqwest::Response, cap: usize) -> Option<Vec<u8>> {
  let mut out = Vec::new();
  while let Some(chunk) = response.chunk().await.ok()? {
    out.extend_from_slice(&chunk);
    if out.len() > cap {
      // Icons this large are not icons; for HTML the head is all we need.
      return (cap == MAX_HTML_BYTES).then(|| {
        out.truncate(cap);
        out
      });
    }
  }
  Some(out)
}

/// `href`s of `<link rel="icon">` tags, plain icons before apple-touch ones (better at 16 px).
fn icon_links(html: &str) -> Vec<String> {
  let lower = html.to_ascii_lowercase();
  let mut icons = Vec::new();
  let mut touch = Vec::new();
  let mut pos = 0;
  while let Some(start) = lower[pos..].find("<link").map(|i| pos + i) {
    let end = lower[start..].find('>').map_or(lower.len(), |i| start + i);
    let attrs = attributes(&html[start + 5..end]);
    pos = end;
    let rel = attrs.get("rel").map(|r| r.to_ascii_lowercase()).unwrap_or_default();
    let Some(href) = attrs.get("href").filter(|h| !h.is_empty()) else { continue };
    let words: Vec<&str> = rel.split_ascii_whitespace().collect();
    if words.contains(&"icon") {
      icons.push(decode_entities(href));
    } else if words.iter().any(|w| w.starts_with("apple-touch-icon")) {
      touch.push(decode_entities(href));
    }
  }
  icons.extend(touch);
  icons
}

/// Attributes of one tag; names lower-cased, values unquoted.
fn attributes(tag: &str) -> HashMap<String, String> {
  let mut out = HashMap::new();
  let bytes = tag.as_bytes();
  let mut i = 0;
  while i < bytes.len() {
    while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
      i += 1;
    }
    let name_start = i;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' && bytes[i] != b'/' {
      i += 1;
    }
    let name = tag[name_start..i].to_ascii_lowercase();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
      i += 1;
    }
    let mut value = String::new();
    if i < bytes.len() && bytes[i] == b'=' {
      i += 1;
      while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
      }
      if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
        let quote = bytes[i];
        let start = i + 1;
        i = start;
        while i < bytes.len() && bytes[i] != quote {
          i += 1;
        }
        value = tag[start..i].to_owned();
        i += 1;
      } else {
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
          i += 1;
        }
        value = tag[start..i].to_owned();
      }
    }
    if !name.is_empty() {
      out.entry(name).or_insert(value);
    }
    if i == name_start {
      i += 1;
    }
  }
  out
}

fn decode_entities(s: &str) -> String {
  s.replace("&amp;", "&").replace("&#x2F;", "/").replace("&#47;", "/").trim().to_owned()
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
  let mut response = Response::new(Vec::new());
  *response.status_mut() = status;
  response
    .headers_mut()
    .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, header::HeaderValue::from_static("*"));
  response
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn finds_icon_links() {
    let html = r#"<head><link rel="apple-touch-icon" href="/t.png"><LINK REL='shortcut icon' HREF='/f.ico?a=1&amp;b=2'>
      <link rel=stylesheet href=/s.css><link rel="mask-icon" href="/m.svg"></head>"#;
    assert_eq!(icon_links(html), vec!["/f.ico?a=1&b=2", "/t.png"]);
  }

  #[test]
  fn rejects_local_hosts() {
    assert!(valid_host("www.instagram.com"));
    assert!(valid_host("example.com:8443"));
    assert!(!valid_host("localhost"));
    assert!(!valid_host("192.168.1.1"));
    assert!(!valid_host("127.0.0.1:80"));
    assert!(!valid_host("printer.local"));
    assert!(!valid_host("a/b"));
  }

  /// Network check: `cargo test --lib favicon -- --ignored`.
  #[tokio::test]
  #[ignore]
  async fn fetches_real_icons() {
    let state = FaviconState::default();
    for host in ["www.instagram.com", "github.com", "www.seznam.cz", "news.ycombinator.com"] {
      let icon = fetch(&state, host).await;
      println!("{host}: {:?}", icon.as_ref().map(|(b, t)| (b.len(), t.clone())));
      assert!(icon.is_some(), "{host}");
    }
  }
}
