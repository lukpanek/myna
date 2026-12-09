//! Files the owner sends to an agent: images go to the model as pictures, PDFs as their text,
//! voice messages as a transcript (Myna's on-device one, or the `[transcription]` endpoint).

use base64::Engine;
use matrix_sdk::Client;
use matrix_sdk::media::{MediaFormat, MediaRequestParameters};
use matrix_sdk::ruma::events::room::MediaSource;
use serde_json::Value;

use crate::config::TranscriptionConfig;

/// Myna puts the transcript of a voice message it sends to an agent here: `{ text, lang }`.
pub const TRANSCRIPT_KEY: &str = "app.myna.transcript";
/// Claude's own limit before it downscales; larger only costs tokens.
const MAX_IMAGE_SIDE: u32 = 1568;
/// The API refuses images above 5 MB (base64 grows them by a third).
const MAX_IMAGE_BYTES: usize = 3_500_000;
const MAX_DOWNLOAD: usize = 30_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Image,
    Pdf,
    Audio,
    Video,
    /// Anything else; text files are read with `read_file`.
    File,
}

pub fn kind_of(content: &Value) -> Option<Kind> {
    let mimetype = content.pointer("/info/mimetype").and_then(Value::as_str).unwrap_or_default();
    let name = filename(content).to_lowercase();
    Some(match content["msgtype"].as_str()? {
        "m.image" => Kind::Image,
        "m.audio" => Kind::Audio,
        "m.video" => Kind::Video,
        "m.file" if mimetype.starts_with("image/") => Kind::Image,
        "m.file" if mimetype == "application/pdf" || name.ends_with(".pdf") => Kind::Pdf,
        "m.file" if mimetype.starts_with("audio/") => Kind::Audio,
        "m.file" => Kind::File,
        _ => return None,
    })
}

pub fn filename(content: &Value) -> &str {
    content["filename"].as_str().or(content["body"].as_str()).unwrap_or("file")
}

pub fn mimetype(content: &Value) -> &str {
    content.pointer("/info/mimetype").and_then(Value::as_str).unwrap_or_default()
}

/// The file of a media message (decrypted when it was sent encrypted).
pub async fn download(client: &Client, content: &Value) -> Result<Vec<u8>, String> {
    if content.pointer("/info/size").and_then(Value::as_u64).is_some_and(|s| s as usize > MAX_DOWNLOAD) {
        return Err("the file is too large".into());
    }
    let source: MediaSource = serde_json::from_value(content.clone()).map_err(|_| "the message has no file".to_owned())?;
    let request = MediaRequestParameters { source, format: MediaFormat::File };
    client.media().get_media_content(&request, true).await.map_err(|e| format!("download failed: {e}"))
}

/// An image ready for the model: base64, at most [`MAX_IMAGE_SIDE`] px on the longer side.
#[derive(Debug, Clone, PartialEq)]
pub struct Image {
    pub media_type: String,
    pub data: String,
}

pub async fn image(bytes: Vec<u8>) -> Result<Image, String> {
    tokio::task::spawn_blocking(move || prepare_image(&bytes)).await.map_err(|e| e.to_string())?
}

fn prepare_image(bytes: &[u8]) -> Result<Image, String> {
    let format = image::guess_format(bytes).map_err(|_| "not an image the agent can read".to_owned())?;
    let passthrough = match format {
        image::ImageFormat::Jpeg => Some("image/jpeg"),
        image::ImageFormat::Png => Some("image/png"),
        image::ImageFormat::Gif => Some("image/gif"),
        image::ImageFormat::WebP => Some("image/webp"),
        _ => None,
    };
    let decoded = image::load_from_memory(bytes).map_err(|e| format!("cannot decode the image: {e}"))?;
    let small = decoded.width().max(decoded.height()) <= MAX_IMAGE_SIDE;
    if let Some(media_type) = passthrough.filter(|_| small && bytes.len() <= MAX_IMAGE_BYTES) {
        return Ok(Image { media_type: media_type.into(), data: base64::engine::general_purpose::STANDARD.encode(bytes) });
    }
    let resized = if small {
        decoded
    } else {
        decoded.resize(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE, image::imageops::FilterType::Triangle)
    };
    let mut out = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
    resized.to_rgb8().write_with_encoder(encoder).map_err(|e| format!("cannot encode the image: {e}"))?;
    Ok(Image { media_type: "image/jpeg".into(), data: base64::engine::general_purpose::STANDARD.encode(&out) })
}

/// The text layer of a PDF. Scanned PDFs have none.
pub async fn pdf_text(bytes: Vec<u8>) -> Result<String, String> {
    let result = tokio::task::spawn_blocking(move || {
        // The parser panics on some malformed files; that must not take the run down.
        std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes))
    })
    .await
    .map_err(|e| e.to_string())?;
    let text = match result {
        Ok(Ok(text)) => text,
        Ok(Err(error)) => return Err(format!("cannot read the PDF: {error}")),
        Err(_) => return Err("cannot read the PDF".into()),
    };
    // Collapse the layout whitespace pdf-extract keeps.
    let text = text.lines().map(str::trim_end).collect::<Vec<_>>().join("\n");
    let text = text.split("\n\n\n").map(str::trim).filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n");
    if text.trim().is_empty() {
        return Err("the PDF has no text layer (a scan?)".into());
    }
    Ok(text)
}

/// Myna's transcript in the event, if it sent one.
pub fn attached_transcript(content: &Value) -> Option<String> {
    content[TRANSCRIPT_KEY]["text"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned)
}

/// A voice message as text: Myna's transcript, else the configured endpoint.
pub async fn transcript(
    client: &Client,
    http: &reqwest::Client,
    config: Option<&TranscriptionConfig>,
    content: &Value,
) -> Result<String, String> {
    if let Some(text) = attached_transcript(content) {
        return Ok(text);
    }
    let config = config.ok_or("no transcript: it was not sent from Myna and the service has no [transcription]")?;
    let bytes = download(client, content).await?;
    transcribe(http, config, bytes, filename(content), mimetype(content)).await
}

async fn transcribe(
    http: &reqwest::Client,
    config: &TranscriptionConfig,
    bytes: Vec<u8>,
    filename: &str,
    mimetype: &str,
) -> Result<String, String> {
    let mut part = reqwest::multipart::Part::bytes(bytes).file_name(filename.to_owned());
    if !mimetype.is_empty() {
        part = part.mime_str(mimetype).map_err(|e| e.to_string())?;
    }
    let mut form = reqwest::multipart::Form::new().part("file", part).text("model", config.model.clone());
    if let Some(language) = &config.language {
        form = form.text("language", language.clone());
    }
    let url = format!("{}/audio/transcriptions", config.base_url.trim_end_matches('/'));
    let mut request = http.post(url).multipart(form).timeout(std::time::Duration::from_secs(120));
    if let Some(env) = &config.api_key_env {
        let key = std::env::var(env).map_err(|_| format!("transcription: set {env}"))?;
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|e| format!("transcription failed: {e}"))?;
    let status = response.status();
    let body: Value = response.json().await.map_err(|e| format!("transcription failed: {e}"))?;
    if !status.is_success() {
        return Err(format!("transcription failed ({status}): {}", body.pointer("/error/message").unwrap_or(&body)));
    }
    body["text"].as_str().map(|t| t.trim().to_owned()).ok_or_else(|| "transcription returned no text".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_png_passes_through_and_large_is_resized() {
        let mut png = Vec::new();
        image::RgbImage::new(10, 10)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        assert_eq!(prepare_image(&png).unwrap().media_type, "image/png");

        let mut big = Vec::new();
        image::RgbImage::new(3000, 2000)
            .write_to(&mut std::io::Cursor::new(&mut big), image::ImageFormat::Png)
            .unwrap();
        let out = prepare_image(&big).unwrap();
        assert_eq!(out.media_type, "image/jpeg");
        let bytes = base64::engine::general_purpose::STANDARD.decode(out.data).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (1568, 1045));
    }
}
