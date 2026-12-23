import Foundation

/// What a table of messages shows: the conversation of a session, or the letters between two.
@MainActor
protocol Feed: AnyObject, Sendable {
  var entries: [Entry] { get }
  var isWorking: Bool { get }
  var turnStarted: Date? { get }
  var loadingOlder: Bool { get }
  /// The reader came near the top of what is loaded.
  func loadOlder()
  /// A line to bring into sight, until it is `revealed`.
  var target: Int? { get }
  func revealed()
  /// Its files are on this Mac.
  var opensFiles: Bool { get }
  /// Files can be put back to how they were at a message.
  var rewinds: Bool { get }
  nonisolated func read(_ picture: API.MessagePicture) async throws -> Data
}

/// Letters: words only, and nobody at work among them.
extension Feed {
  var isWorking: Bool { false }
  var turnStarted: Date? { nil }
  var target: Int? { nil }
  func revealed() {}
  var opensFiles: Bool { false }
  var rewinds: Bool { false }
  nonisolated func read(_ picture: API.MessagePicture) async throws -> Data { throw CocoaError(.fileNoSuchFile) }
}

extension [Entry] {
  /// The entries under a line that says how far up they reach, every day of them under its date.
  func marked(top: String) -> [Entry] {
    var day: Date?
    var result = [Entry(id: "top", date: nil, kind: .mark(top))]
    result.reserveCapacity(count + 8)
    for entry in self {
      if let date = entry.date.map(Calendar.current.startOfDay), day.map({ date > $0 }) ?? true {
        result.append(Entry(id: "day:\(Int(date.timeIntervalSince1970))", date: nil, kind: .day(date)))
        day = date
      }
      result.append(entry)
    }
    return result
  }
}
