import AVFoundation
import Foundation
import Speech

@main
enum MiaoSpeech {
  static func main() async {
    if #available(macOS 26, *) {
      do { try await run() } catch { fail(short(error)) }
    } else {
      fail("requires macOS 26")
    }
  }
}

private struct Fail: Error { let message: String }

private func fail(_ message: String) -> Never {
  emit(["error": message])
  exit(1)
}

private func short(_ error: Error) -> String {
  if let fail = error as? Fail { return fail.message }
  let text = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
  return text.isEmpty ? "analyze failed" : String(text.prefix(80))
}

private func emit(_ object: [String: String]) {
  guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
  data.append(0x0A)
  FileHandle.standardOutput.write(data)
}

private func joined(_ parts: [String]) -> String {
  parts.joined().trimmingCharacters(in: .whitespacesAndNewlines)
}

private func sameLocale(_ a: Locale, _ b: Locale) -> Bool {
  a.identifier.replacingOccurrences(of: "-", with: "_") == b.identifier.replacingOccurrences(of: "-", with: "_")
}

private func installed(_ locales: [Locale], _ locale: Locale) -> Bool {
  locales.contains { sameLocale($0, locale) }
}

private func pcmBuffer(_ data: Data, format: AVAudioFormat) -> AVAudioPCMBuffer? {
  let frames = data.count / 2
  guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)) else { return nil }
  buffer.frameLength = AVAudioFrameCount(frames)
  data.withUnsafeBytes { raw in
    guard let src = raw.bindMemory(to: Int16.self).baseAddress, let dst = buffer.int16ChannelData?[0] else { return }
    dst.update(from: src, count: frames)
  }
  return buffer
}

private func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
  let ratio = format.sampleRate / buffer.format.sampleRate
  let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up) + 32)
  guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: max(capacity, 1)) else { return nil }
  var consumed = false
  var error: NSError?
  converter.convert(to: out, error: &error) { _, status in
    if consumed { status.pointee = .noDataNow; return nil }
    consumed = true
    status.pointee = .haveData
    return buffer
  }
  return error == nil && out.frameLength > 0 ? out : nil
}

private func analyzerInput(from data: Data, source: AVAudioFormat, target: AVAudioFormat, converter: AVAudioConverter?) -> AnalyzerInput? {
  guard let src = pcmBuffer(data, format: source) else { return nil }
  if source == target || converter == nil { return AnalyzerInput(buffer: src) }
  guard let converted = convert(src, with: converter!, to: target) else { return nil }
  return AnalyzerInput(buffer: converted)
}

@available(macOS 26, *)
private func chooseModule(locale raw: String) async throws -> (any SpeechModule, Bool) {
  let requested = Locale(identifier: raw.replacingOccurrences(of: "_", with: "-"))
  if SpeechTranscriber.isAvailable,
     let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested),
     installed(await SpeechTranscriber.installedLocales, locale) {
    return (SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: []), false)
  }
  if let locale = await DictationTranscriber.supportedLocale(equivalentTo: requested),
     installed(await DictationTranscriber.installedLocales, locale) {
    return (DictationTranscriber(locale: locale, preset: .progressiveLongDictation), true)
  }
  let speechLocale = await SpeechTranscriber.supportedLocale(equivalentTo: requested)
  let dictationLocale = await DictationTranscriber.supportedLocale(equivalentTo: requested)
  throw Fail(message: speechLocale != nil || dictationLocale != nil ? "locale not installed" : "unsupported locale")
}

@available(macOS 26, *)
private func run() async throws {
  guard CommandLine.arguments.count >= 2, !CommandLine.arguments[1].isEmpty else { throw Fail(message: "missing locale") }

  let (module, dictation) = try await chooseModule(locale: CommandLine.arguments[1])
  guard let target = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
    throw Fail(message: "locale not installed")
  }
  guard let source = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true) else {
    throw Fail(message: "bad pcm format")
  }
  let converter = source == target ? nil : AVAudioConverter(from: source, to: target)
  if source != target && converter == nil { throw Fail(message: "pcm convert failed") }

  let analyzer = SpeechAnalyzer(modules: [module])
  try await analyzer.prepareToAnalyze(in: target)

  let state = Transcript()
  let reader = Task {
    if dictation {
      for try await result in (module as! DictationTranscriber).results { state.take(result.isFinal, String(result.text.characters)) }
    } else {
      for try await result in (module as! SpeechTranscriber).results { state.take(result.isFinal, String(result.text.characters)) }
    }
  }

  let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
  let started = Task { try await analyzer.start(inputSequence: stream) }
  var pending = Data()
  while true {
    let chunk = FileHandle.standardInput.availableData
    if chunk.isEmpty { break }
    pending.append(chunk)
    let usable = pending.count - pending.count % 2
    guard usable > 0 else { continue }
    let slice = pending.prefix(usable)
    pending.removeFirst(usable)
    if let input = analyzerInput(from: Data(slice), source: source, target: target, converter: converter) {
      continuation.yield(input)
    }
  }
  continuation.finish()
  try await started.value
  try await analyzer.finalizeAndFinishThroughEndOfInput()
  try await reader.value
  emit(["final": state.preview])
}

@available(macOS 26, *)
private final class Transcript: @unchecked Sendable {
  private var finals: [String] = []
  private var volatile = ""
  private var last = ""
  var preview: String { joined(finals + [volatile]) }

  func take(_ isFinal: Bool, _ text: String) {
    if isFinal {
      finals.append(text)
      volatile = ""
    } else {
      volatile = text
    }
    let now = preview
    guard now != last else { return }
    last = now
    emit(["partial": now])
  }
}
