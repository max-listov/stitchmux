import Foundation

/// The part of a stored conversation that has been read.
///
/// Lines are the transcript's own absolute numbers. The recent end comes from the daemon's stream,
/// which says every later change by the id of its message; what is above it does not change, and is
/// read once, a page at a time.
struct History: Sendable {
  let conversation: String
  private(set) var older: [Message] = []
  private(set) var recent: [Message]
  private(set) var messages: [Message]
  private(set) var from: Int
  private(set) var lastLine: Int
  private(set) var reachedStart: Bool
  private(set) var earlierFiles: Int

  init(_ opened: API.TranscriptEventOpened) {
    conversation = opened.conversation
    recent = opened.messages
    messages = opened.messages
    from = Int(opened.window.firstLine)
    lastLine = Int(opened.window.lastLine)
    reachedStart = opened.window.reachedStart
    earlierFiles = Int(opened.window.earlierFiles)
  }

  /// Share of the conversation's lines that has been read.
  var share: Double {
    reachedStart || lastLine <= 0 ? 1 : min(1, max(0, Double(lastLine - from + 1) / Double(lastLine)))
  }

  /// Opened again after a break: what was read above the recent end is still true, if the two meet.
  mutating func keep(_ before: History) {
    guard before.conversation == conversation, lastLine >= before.lastLine, from <= before.lastLine + 1, from > before.from else { return }
    older = Self.join(before.older, before.recent.filter { Int($0.seq) < from })
    messages = Self.join(older, recent)
    (from, reachedStart) = (before.from, before.reachedStart)
  }

  mutating func take(_ change: API.TranscriptEventChanged) {
    var next = Dictionary(change.messages.map { ($0.id, $0) }) { $1 }
    let removed = Set(change.removed)
    recent = recent.compactMap { removed.contains($0.id) ? nil : next.removeValue(forKey: $0.id) ?? $0 }
    let last = recent.last?.seq
    let added = change.messages.filter { next[$0.id] != nil }
    // The storage is read again from a line on: a call above it gets its result as a message of its own.
    recent = Self.join(recent, added)
    if let last, added.contains(where: { $0.seq < last }) { recent.sort { $0.seq < $1.seq } }
    messages = Self.join(older, recent)
    lastLine = Int(change.lastLine)
  }

  /// The page just before what has been read.
  mutating func prepend(_ page: Transcript) {
    older = Self.join(page.messages, older)
    messages = Self.join(older, recent)
    from = Int(page.window.firstLine)
    reachedStart = page.window.reachedStart
  }

  /// Two neighbouring parts as one: a result that opens the second belongs to its call in the first.
  static func join(_ older: [Message], _ newer: [Message]) -> [Message] {
    guard !older.isEmpty else { return newer }
    var loose: [String: Message] = [:]
    for message in newer where message.kind == .toolResult {
      if let call = message.toolCallId { loose[call] = message }
    }
    guard !loose.isEmpty else { return older + newer }
    var taken = Set<String>()
    let calls = older.map { message -> Message in
      guard message.kind == .toolCall, !message.done, let id = message.toolCallId, let result = loose[id]
      else { return message }
      taken.insert(result.id)
      var call = message
      call.done = true
      call.status = result.status
      call.resultText = result.text
      call.changes = result.changes ?? call.changes
      call.resultImages = result.resultImages ?? call.resultImages
      call.result = (result.text ?? "").firstLine(limit: 48) ?? "done"
      return call
    }
    return calls + newer.filter { !taken.contains($0.id) }
  }
}

extension String {
  /// The first line that says something, without tags.
  func firstLine(limit: Int = 200) -> String? {
    for line in split(separator: "\n") {
      let text = line.replacing(#/<[^>\n]*>/#, with: " ").trimmingCharacters(in: .whitespaces)
      if !text.isEmpty { return text.count > limit ? text.prefix(limit) + "…" : text }
    }
    return nil
  }
  func inside(_ tag: String) -> String? {
    guard let start = range(of: "<\(tag)>"), let end = range(of: "</\(tag)>", range: start.upperBound..<endIndex)
    else { return nil }
    return self[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
