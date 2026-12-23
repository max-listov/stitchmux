import AppKit
import ImageIO

/// What the Gecko Voice command knows about recordings. The command is optional: without it nothing
/// here runs and a pasted recording stays plain text.
@MainActor
final class VoiceStore {
  static let shared = VoiceStore()
  private static let setting = "showsVoice"

  struct Frame: Sendable { let number: Int; let file: URL; let seconds: Double }
  struct Recording: Sendable {
    var date: Date?
    var seconds: Double?
    var frames: [Frame] = []
    var video: URL?
  }
  enum State { case loading, ready(Recording), failed(String) }

  let command: String?
  init(command: String? = VoiceStore.find()) { self.command = command }

  var isOn: Bool {
    get { command != nil && UserDefaults.standard.object(forKey: Self.setting) as? Bool ?? true }
    set { UserDefaults.standard.set(newValue, forKey: Self.setting) }
  }

  nonisolated static func find() -> String? {
    let environment = ProcessInfo.processInfo.environment
    if let given = environment["STITCHMUX_DESKTOP_VOICE"] { return given.isEmpty ? nil : given }
    return ["\(NSHomeDirectory())/.local/bin/gv", "/opt/homebrew/bin/gv", "/usr/local/bin/gv"]
      .first { FileManager.default.isExecutableFile(atPath: $0) }
  }

  private final class Box { var state = State.loading; var waiting: [() -> Void] = []; var asked = Date.now }
  private var known: [String: Box] = [:]
  /// Those not read yet, the last one asked for at the end: it is the one that is looked at.
  private var queue: [String] = []
  private var isReading = false
  /// A recording that has not arrived from another device yet may be there a little later.
  private static let again: TimeInterval = 30

  /// What is known now; `ready` runs once when that was "loading" and stops being so.
  func state(_ id: String, ready: @escaping () -> Void) -> State {
    if let box = known[id] {
      switch box.state {
      case .loading: box.waiting.append(ready); return .loading
      case .failed where box.asked.timeIntervalSinceNow < -Self.again: break
      default: return box.state
      }
    }
    guard let command else { return .failed("The gv command was not found") }
    let box = Box()
    box.waiting = [ready]
    known[id] = box
    queue.append(id)
    if !isReading { Task { await readAll(command) } }
    return .loading
  }

  /// One at a time: a long conversation scrolled through must not start a crowd of processes.
  private func readAll(_ command: String) async {
    guard !isReading else { return }
    isReading = true
    while let id = queue.popLast() {
      guard let box = known[id] else { continue }
      do { box.state = .ready(try await Self.read(id, command: command)) } catch { box.state = .failed(Trouble.text(error)) }
      box.asked = .now
      let waiting = box.waiting
      box.waiting = []
      waiting.forEach { $0() }
    }
    isReading = false
  }

  private struct Answer: Decodable {
    struct Spoken: Decodable { let recording: About? }
    struct About: Decodable { let recordedAt: String?; let durationSeconds: Double? }
    struct Visual: Decodable { let number: Int?; let offsetMs: Double?; let path: String? }
    let spoken: Spoken?
    let visuals: [Visual]?
    let videos: [Visual]?
  }

  private nonisolated static func read(_ id: String, command: String) async throws -> Recording {
    let data = try await Task.detached(priority: .userInitiated) {
      let process = Process()
      process.executableURL = URL(filePath: command)
      process.arguments = [id, "--json"]
      // A person looks, not an agent: whatever session started this app must not sign the reading.
      process.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory()]
      process.standardInput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      let output = Pipe()
      process.standardOutput = output
      try process.run()
      let limit = DispatchWorkItem { process.terminate() }
      DispatchQueue.global().asyncAfter(deadline: .now() + 20, execute: limit)
      let data = output.fileHandleForReading.readDataToEndOfFile()
      process.waitUntilExit()
      limit.cancel()
      guard process.terminationStatus == 0 else { throw Command.Failure(text: "Gecko Voice did not find this recording") }
      return data
    }.value
    let answer = try JSONDecoder().decode(Answer.self, from: data)
    let about = answer.spoken?.recording
    return Recording(
      date: Time.date(about?.recordedAt), seconds: about?.durationSeconds,
      frames: (answer.visuals ?? []).enumerated().compactMap { index, visual in
        visual.path.map { Frame(number: visual.number ?? index + 1, file: URL(filePath: $0), seconds: (visual.offsetMs ?? 0) / 1000) }
      },
      video: answer.videos?.lazy.compactMap(\.path).first.map { URL(filePath: $0) })
  }

  private let small: NSCache<NSURL, NSImage> = { let cache = NSCache<NSURL, NSImage>(); cache.countLimit = 120; return cache }()

  /// A picture at the size it is drawn at; the whole one is only opened by a click.
  func thumbnail(_ file: URL) async -> NSImage? {
    if let image = small.object(forKey: file as NSURL) { return image }
    let read = await Task.detached(priority: .utility) { () -> CGImage? in
      guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil }
      return CGImageSourceCreateThumbnailAtIndex(source, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 360] as CFDictionary)
    }.value
    guard let read else { return nil }
    let image = NSImage(cgImage: read, size: .zero)
    small.setObject(image, forKey: file as NSURL)
    return image
  }
}
