import Foundation

/// A Gecko Voice recording pasted into a message. The paste is the text of the recording, with ⟦1⟧
/// where a picture of the screen was taken, and a last line that names it: `⟦1–3⟧ gv <id>`.
struct VoiceNote: Equatable, Sendable {
  let id: String
  /// How many pictures the paste says it has, so their place is known before they are read.
  let frames: Int
  let hasVideo: Bool

  /// The parts of a message in order: what was said, with its marks, and the recordings it came from.
  struct Spoken: Equatable, Sendable {
    enum Part: Equatable, Sendable { case text(String), mark(String, number: Int?, note: String) }
    var parts: [Part] = []
    var notes: [VoiceNote] = []
  }

  /// Its own marks are one for a screen video and one for the range of pictures; those before them were said.
  nonisolated(unsafe) private static let signature =
    #/(?m)(?:^|(?=⟦))[ \t]*(?<marks>(?:⟦▶\d{0,2}⟧[ \t]*)?(?:⟦[\d–-]{1,9}⟧[ \t]*)?)gv (?<id>[a-z][a-z0-9]{7,23})[ \t]*$/#
  nonisolated(unsafe) fileprivate static let mark = #/⟦(?:(?<number>\d{1,3})|▶\d{0,2})⟧/#
  nonisolated(unsafe) private static let range = #/⟦(?:\d{1,3}[–-])?(?<last>\d{1,3})⟧/#

  /// Nil when the message holds no recording: then it is shown as it was written.
  static func read(_ text: String) -> Spoken? {
    guard text.contains("gv ") else { return nil }
    var spoken = Spoken()
    var start = text.startIndex
    for found in text.matches(of: signature) {
      let id = String(found.id)
      let frames = found.marks.matches(of: range).compactMap { Int($0.last) }.max() ?? 0
      spoken.notes.append(.init(id: id, frames: min(frames, 99), hasVideo: found.marks.contains("▶")))
      spoken.add(text[start..<found.range.lowerBound], of: id)
      start = found.range.upperBound
    }
    guard let last = spoken.notes.last else { return nil }
    spoken.add(text[start...], of: last.id)
    return spoken
  }

  /// Where the Gecko Voice app shows the recording.
  var link: URL? { URL(string: "geckovoice://recording/\(id)") }
}

extension VoiceNote.Spoken {
  fileprivate mutating func add(_ text: Substring, of note: String) {
    var words = String(text).trimmingCharacters(in: .newlines)
    guard !words.isBlank else { return }
    if !parts.isEmpty { words = "\n\n" + words }
    var start = words.startIndex
    for found in words.matches(of: VoiceNote.mark) {
      if start < found.range.lowerBound { parts.append(.text(String(words[start..<found.range.lowerBound]))) }
      parts.append(.mark(String(found.output.0), number: found.number.flatMap { Int($0) }, note: note))
      start = found.range.upperBound
    }
    if start < words.endIndex { parts.append(.text(String(words[start...]))) }
  }
}
