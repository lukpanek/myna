//! On-device transcription of voice messages (native/speech.swift, macOS 26+).
//!
//! The frontend invokes `transcribe_audio` with the (decrypted) audio file as a
//! raw body; `x-mimetype` and `x-locale` headers carry the rest. Errors are codes
//! the frontend translates: `unsupported-os`, `unsupported-locale`, `failed`.

use tauri::ipc::{InvokeBody, Request};

#[tauri::command]
pub async fn transcribe_audio(request: Request<'_>) -> Result<String, String> {
  let InvokeBody::Raw(body) = request.body() else {
    return Err("failed: expected a raw audio body".into());
  };
  let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
  let ext = extension(header("x-mimetype").unwrap_or_default());
  let locale = header("x-locale").unwrap_or("en-US").to_owned();
  transcribe(body.clone(), ext, locale).await
}

/// Core Audio sniffs most formats, but a matching extension keeps it from guessing.
fn extension(mimetype: &str) -> &'static str {
  let base = mimetype.split(';').next().unwrap_or_default().trim();
  match base {
    "audio/mp4" | "audio/x-m4a" | "audio/aac" => "m4a",
    "audio/mpeg" | "audio/mp3" => "mp3",
    "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
    "audio/webm" => "webm",
    "audio/flac" => "flac",
    _ => "ogg",
  }
}

#[cfg(target_os = "macos")]
async fn transcribe(bytes: Vec<u8>, ext: &str, locale: String) -> Result<String, String> {
  use std::ffi::{c_char, c_void, CStr, CString};
  use tokio::sync::oneshot;

  type Reply = oneshot::Sender<(i32, Option<String>)>;

  extern "C" {
    fn myna_transcribe(
      bytes: *const u8,
      count: isize,
      ext: *const c_char,
      locale: *const c_char,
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

  if bytes.is_empty() {
    return Ok(String::new());
  }
  let ext = CString::new(ext).unwrap_or_default();
  let locale = CString::new(locale).map_err(|_| "unsupported-locale".to_owned())?;
  let (tx, rx) = oneshot::channel::<(i32, Option<String>)>();
  let ctx = Box::into_raw(Box::new(tx)).cast::<c_void>();
  // SAFETY: Swift copies `bytes`, `ext` and `locale` before returning.
  unsafe {
    myna_transcribe(bytes.as_ptr(), bytes.len() as isize, ext.as_ptr(), locale.as_ptr(), ctx, done);
  }
  match rx.await {
    Ok((0, text)) => Ok(text.unwrap_or_default()),
    Ok((1, _)) => Err("unsupported-os".into()),
    Ok((2, _)) => Err("unsupported-locale".into()),
    Ok((_, text)) => Err(format!("failed: {}", text.unwrap_or_default())),
    Err(_) => Err("failed".into()),
  }
}

#[cfg(not(target_os = "macos"))]
async fn transcribe(_bytes: Vec<u8>, _ext: &str, _locale: String) -> Result<String, String> {
  Err("unsupported-os".into())
}
