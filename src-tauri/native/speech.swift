// On-device transcription of voice messages (SpeechAnalyzer + DictationTranscriber,
// macOS 26+). Compiled into a static library by build.rs and called from
// src/transcribe.rs. Dictation, not SpeechTranscriber: only the dictation model
// covers Czech and Slovak.

import AVFoundation
import Foundation
import Speech

public typealias TranscribeDone = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>?) -> Void

// Status codes shared with transcribe.rs.
private let statusOk: Int32 = 0
private let statusUnsupportedOs: Int32 = 1
private let statusUnsupportedLocale: Int32 = 2
private let statusFailed: Int32 = 3

private struct TranscribeError: Error {
  let status: Int32
  let message: String
}

/// Transcribes an audio file (any format Core Audio reads, incl. Ogg Opus).
/// `done` is called exactly once, from another thread.
@_cdecl("myna_transcribe")
public func mynaTranscribe(
  bytes: UnsafePointer<UInt8>,
  count: Int,
  ext: UnsafePointer<CChar>,
  locale: UnsafePointer<CChar>,
  ctx: UnsafeMutableRawPointer?,
  done: TranscribeDone
) {
  let data = Data(bytes: bytes, count: count)
  let fileExt = String(cString: ext)
  let localeId = String(cString: locale)
  guard #available(macOS 26.0, *) else {
    done(ctx, statusUnsupportedOs, nil)
    return
  }
  Task {
    do {
      let text = try await transcribe(data, ext: fileExt, localeId: localeId)
      text.withCString { done(ctx, statusOk, $0) }
    } catch let error as TranscribeError {
      error.message.withCString { done(ctx, error.status, $0) }
    } catch {
      error.localizedDescription.withCString { done(ctx, statusFailed, $0) }
    }
  }
}

@available(macOS 26.0, *)
private func transcribe(_ data: Data, ext: String, localeId: String) async throws -> String {
  // "cs" alone is rejected; map it to the supported regional variant.
  guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: localeId)) else {
    throw TranscribeError(status: statusUnsupportedLocale, message: localeId)
  }
  let transcriber = DictationTranscriber(locale: locale, preset: .longDictation)
  // The language model is downloaded by the system the first time a language is used.
  if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
    try await request.downloadAndInstall()
  }

  // AVAudioFile only opens URLs; analyzeSequence(from:) converts to the model's format.
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("myna-transcribe-\(UUID().uuidString).\(ext)")
  defer { try? FileManager.default.removeItem(at: url) }
  try data.write(to: url)
  let file = try AVAudioFile(forReading: url)

  let analyzer = SpeechAnalyzer(modules: [transcriber])
  async let text = transcriber.results.reduce(into: "") { text, result in
    text += String(result.text.characters)
  }
  if let last = try await analyzer.analyzeSequence(from: file) {
    try await analyzer.finalizeAndFinish(through: last)
  } else {
    await analyzer.cancelAndFinishNow()
  }
  return try await text.trimmingCharacters(in: .whitespacesAndNewlines)
}
