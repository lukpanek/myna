//! On-device summaries of unread messages through Apple's Foundation Models
//! (native/summary.swift, macOS 26+ with Apple Intelligence on).

/// Whether summaries work right now: `ok`, `unsupported-os` or `unavailable`.
#[tauri::command]
pub fn summary_status() -> &'static str {
  #[cfg(target_os = "macos")]
  {
    extern "C" {
      fn myna_summary_status() -> i32;
    }
    // SAFETY: no arguments; only reads the model's availability.
    match unsafe { myna_summary_status() } {
      0 => "ok",
      1 => "unsupported-os",
      _ => "unavailable",
    }
  }
  #[cfg(not(target_os = "macos"))]
  "unsupported-os"
}

/// Summarizes `transcript` ("Name: text" per line). Rejects with a code:
/// `unsupported-os`, `unavailable`, `unsupported-locale` or `failed: <reason>`.
#[tauri::command]
pub async fn summarize_messages(instructions: String, transcript: String) -> Result<String, String> {
  summarize(instructions, transcript).await
}

#[cfg(target_os = "macos")]
async fn summarize(instructions: String, transcript: String) -> Result<String, String> {
  use std::ffi::{c_char, c_void, CStr, CString};
  use tokio::sync::oneshot;

  type Reply = oneshot::Sender<(i32, Option<String>)>;

  extern "C" {
    fn myna_summarize(
      instructions: *const c_char,
      transcript: *const c_char,
      ctx: *mut c_void,
      done: extern "C" fn(*mut c_void, i32, *const c_char),
    );
  }

  extern "C" fn done(ctx: *mut c_void, status: i32, text: *const c_char) {
    // SAFETY: `ctx` is the Box leaked below; Swift calls `done` exactly once.
    let reply = unsafe { Box::from_raw(ctx.cast::<Reply>()) };
    let text = (!text.is_null()).then(|| unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned());
    let _ = reply.send((status, text));
  }

  let instructions = CString::new(instructions).map_err(|_| "failed: invalid instructions".to_owned())?;
  let transcript = CString::new(transcript.replace('\0', "")).unwrap_or_default();
  let (tx, rx) = oneshot::channel::<(i32, Option<String>)>();
  let ctx = Box::into_raw(Box::new(tx)).cast::<c_void>();
  // SAFETY: Swift copies both strings before returning.
  unsafe { myna_summarize(instructions.as_ptr(), transcript.as_ptr(), ctx, done) };
  match rx.await {
    Ok((0, text)) => Ok(text.unwrap_or_default()),
    Ok((1, _)) => Err("unsupported-os".into()),
    Ok((2, _)) => Err("unavailable".into()),
    Ok((3, _)) => Err("unsupported-locale".into()),
    Ok((_, text)) => Err(format!("failed: {}", text.unwrap_or_default())),
    Err(_) => Err("failed".into()),
  }
}

#[cfg(not(target_os = "macos"))]
async fn summarize(_instructions: String, _transcript: String) -> Result<String, String> {
  Err("unsupported-os".into())
}
