//! Cookie-based bridge logins (Meta, Google Messages, Slack, …): the user signs in to the
//! network's website in a separate window and we read the resulting cookies,
//! including HttpOnly ones that page script cannot see. Bridges may also send an
//! `extract_js` script whose promise resolves with values the page holds (Slack's
//! `xoxc-` token, a CAPTCHA token).

use std::{
  collections::HashMap,
  sync::{Arc, Mutex},
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const DEFAULT_USER_AGENT: &str =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const LABEL: &str = "cookie-login";
const POLL_INTERVAL: Duration = Duration::from_secs(1);
/// The extract script reports its result by navigating here; the navigation is
/// intercepted and blocked, so the page never gets access to Tauri IPC.
const RESULT_HOST: &str = "myna-cookie-login.invalid";

#[derive(Deserialize)]
pub struct CookieSpec {
  name: String,
  domain: Option<String>,
}

#[derive(Serialize)]
pub struct CookieLoginResult {
  /// Cookie name -> value.
  cookies: HashMap<String, String>,
  /// Keys of the object the extract script resolved with (string values only).
  extracted: HashMap<String, String>,
}

type Extracted = Arc<Mutex<Option<HashMap<String, String>>>>;

/// Opens the login window and resolves once every requested cookie exists and the
/// extract script (if any) has resolved, or with `None` when the user closes the window.
#[tauri::command]
pub async fn open_cookie_login<R: Runtime>(
  app: AppHandle<R>,
  url: String,
  user_agent: Option<String>,
  cookies: Vec<CookieSpec>,
  extract_js: Option<String>,
  title: String,
) -> Result<Option<CookieLoginResult>, String> {
  if let Some(existing) = app.get_webview_window(LABEL) {
    let _ = existing.unminimize();
    let _ = existing.set_focus();
    return Err("login_window_open".into());
  }
  let start: Url = url.parse().map_err(|_| "invalid_login_url".to_string())?;
  if !matches!(start.scheme(), "https" | "http") {
    return Err("invalid_login_url".into());
  }
  let extract_js = extract_js.filter(|js| !js.trim().is_empty());
  if cookies.is_empty() && extract_js.is_none() {
    return Err("no_cookies".into());
  }

  // Ephemeral data store: every login starts signed out and leaves nothing behind.
  let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(start.clone()))
    .title(title)
    .inner_size(1000.0, 760.0)
    .min_inner_size(480.0, 480.0)
    .center()
    .incognito(true);
  // Meta and Google reject the default embedded-webview user agent, so fall back to desktop Chrome.
  let ua = user_agent.as_deref().filter(|ua| !ua.is_empty()).unwrap_or(DEFAULT_USER_AGENT);
  builder = builder.user_agent(ua);
  let extracted: Extracted = Arc::default();
  if let Some(js) = &extract_js {
    let sink = extracted.clone();
    builder = builder.initialization_script(extract_script(js)).on_navigation(move |url| {
      if url.host_str() != Some(RESULT_HOST) {
        return true;
      }
      if let Some(values) = parse_result(url) {
        *sink.lock().unwrap() = Some(values);
      }
      false
    });
  }
  let window = builder.build().map_err(|e| format!("login_window_failed: {e}"))?;

  let urls = lookup_urls(&start, &cookies);
  loop {
    tokio::time::sleep(POLL_INTERVAL).await;
    if app.get_webview_window(LABEL).is_none() {
      focus_main(&app);
      return Ok(None);
    }
    // Reading cookies blocks on the webview's thread (and deadlocks WebView2 on a sync path).
    let reader = window.clone();
    let urls = urls.clone();
    let found = tauri::async_runtime::spawn_blocking(move || read_cookies(&reader, &urls))
      .await
      .map_err(|e| e.to_string())?;
    let Some(values) = match_cookies(&cookies, &found) else { continue };
    let extracted = match &extract_js {
      None => HashMap::new(),
      Some(_) => match extracted.lock().unwrap().clone() {
        Some(extracted) => extracted,
        None => continue,
      },
    };
    let _ = window.close();
    focus_main(&app);
    return Ok(Some(CookieLoginResult { cookies: values, extracted }));
  }
}

/// Runs the bridge's script (an expression evaluating to a promise) once the DOM is
/// there, on every page load of the main frame, and reports what it resolves with.
fn extract_script(js: &str) -> String {
  let expr = js.trim().trim_end_matches(';');
  format!(
    r#"(() => {{
  if (window.top !== window) return;
  const run = () => {{
    Promise.resolve()
      .then(() => ({expr}
      ))
      .then(
        (result) => {{
          location.href = 'https://{RESULT_HOST}/?data=' + encodeURIComponent(JSON.stringify(result ?? {{}}));
        }},
        (err) => console.error('[myna] extract_js failed', err),
      );
  }};
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, {{ once: true }});
  else run();
}})();"#
  )
}

fn parse_result(url: &Url) -> Option<HashMap<String, String>> {
  let (_, data) = url.query_pairs().find(|(key, _)| key == "data")?;
  let serde_json::Value::Object(map) = serde_json::from_str(&data).ok()? else { return None };
  Some(
    map
      .into_iter()
      .filter_map(|(key, value)| match value {
        serde_json::Value::String(s) if !s.is_empty() => Some((key, s)),
        _ => None,
      })
      .collect(),
  )
}

/// The start page plus each requested cookie domain, since `cookies_for_url` only
/// returns cookies that would be sent to that exact URL.
fn lookup_urls(start: &Url, cookies: &[CookieSpec]) -> Vec<Url> {
  let mut urls = vec![start.clone()];
  for domain in cookies.iter().filter_map(|c| c.domain.as_deref()) {
    let host = domain.trim_start_matches('.');
    if let Ok(url) = Url::parse(&format!("https://{host}/")) {
      if !urls.contains(&url) {
        urls.push(url);
      }
    }
  }
  urls
}

/// `(name, domain, value)`; host-only cookies get the host they were read for.
fn read_cookies<R: Runtime>(window: &WebviewWindow<R>, urls: &[Url]) -> Vec<(String, String, String)> {
  let mut out = Vec::new();
  for url in urls {
    let host = url.host_str().unwrap_or_default().to_owned();
    let Ok(cookies) = window.cookies_for_url(url.clone()) else { continue };
    for cookie in cookies {
      let domain = cookie.domain().map(str::to_owned).unwrap_or_else(|| host.clone());
      out.push((cookie.name().to_owned(), domain, cookie.value().to_owned()));
    }
  }
  out
}

fn match_cookies(specs: &[CookieSpec], found: &[(String, String, String)]) -> Option<HashMap<String, String>> {
  let mut values = HashMap::new();
  for spec in specs {
    let wanted = spec.domain.as_deref().map(normalize_domain);
    let (_, _, value) = found.iter().find(|(name, domain, value)| {
      name == &spec.name
        && !value.is_empty()
        && wanted.as_deref().is_none_or(|wanted| {
          let domain = normalize_domain(domain);
          domain == wanted || domain.ends_with(&format!(".{wanted}"))
        })
    })?;
    values.insert(spec.name.clone(), value.clone());
  }
  Some(values)
}

fn normalize_domain(domain: &str) -> String {
  domain.trim_start_matches('.').to_ascii_lowercase()
}

fn focus_main<R: Runtime>(app: &AppHandle<R>) {
  if let Some(main) = app.get_webview_window("main") {
    let _ = main.set_focus();
  }
}
