// On-device summaries of unread chat messages (Foundation Models, macOS 26+).
// Compiled with speech.swift by build.rs and called from src/summary.rs.

import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

public typealias SummaryDone = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>?) -> Void

// Status codes shared with summary.rs.
private let summaryOk: Int32 = 0
private let summaryUnsupportedOs: Int32 = 1
/// Apple Intelligence is off, the Mac is not eligible or the model is still downloading.
private let summaryUnavailable: Int32 = 2
private let summaryUnsupportedLocale: Int32 = 3
private let summaryFailed: Int32 = 4

/// 0 = the model can summarize now, otherwise one of the status codes above.
@_cdecl("myna_summary_status")
public func mynaSummaryStatus() -> Int32 {
  #if canImport(FoundationModels)
  guard #available(macOS 26.0, *) else { return summaryUnsupportedOs }
  if case .available = SystemLanguageModel.default.availability { return summaryOk }
  return summaryUnavailable
  #else
  return summaryUnsupportedOs
  #endif
}

/// Summarizes `transcript` (one "Name: text" line per message) following `instructions`.
/// `done` is called exactly once, from another thread.
@_cdecl("myna_summarize")
public func mynaSummarize(
  instructions: UnsafePointer<CChar>,
  transcript: UnsafePointer<CChar>,
  ctx: UnsafeMutableRawPointer?,
  done: SummaryDone
) {
  #if canImport(FoundationModels)
  let instructionsText = String(cString: instructions)
  let transcriptText = String(cString: transcript)
  guard #available(macOS 26.0, *) else {
    done(ctx, summaryUnsupportedOs, nil)
    return
  }
  guard case .available = SystemLanguageModel.default.availability else {
    done(ctx, summaryUnavailable, nil)
    return
  }
  Task {
    do {
      let session = LanguageModelSession(instructions: instructionsText)
      // Low temperature: stick to what the messages say.
      let response = try await session.respond(to: transcriptText, options: GenerationOptions(temperature: 0.2))
      response.content.trimmingCharacters(in: .whitespacesAndNewlines).withCString { done(ctx, summaryOk, $0) }
    } catch LanguageModelSession.GenerationError.unsupportedLanguageOrLocale(_) {
      done(ctx, summaryUnsupportedLocale, nil)
    } catch {
      String(describing: error).withCString { done(ctx, summaryFailed, $0) }
    }
  }
  #else
  done(ctx, summaryUnsupportedOs, nil)
  #endif
}
