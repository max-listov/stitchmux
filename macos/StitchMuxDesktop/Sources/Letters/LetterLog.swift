import Foundation
import Observation

/// One letter, whichever machines wrote it down.
struct LetterLine: Identifiable, Equatable {
  let id: String
  let letter: Letter
  let date: Date?
  /// `machine:session`, the way the rest of the app names a session.
  let from: String
  let to: String

  init(_ letter: Letter) {
    self.letter = letter
    // Both machines wrote down a letter between them; it is still one letter.
    id = letter.messageId ?? [letter.machine, letter.ts, letter.from, letter.to].joined(separator: "|")
    date = Time.date(letter.ts)
    from = Framing.shortSender(letter.from)
    to = Framing.shortSender(letter.to)
  }
  var pair: Pair { Pair(from, to) }
  /// It never left the machine it was written on.
  var failure: String? { letter.note.hasPrefix("NOT SENT") ? letter.note : nil }

  /// What became of it, when nobody read it.
  var fate: String? { failure ?? (letter.kind == .chat && !letter.note.isEmpty ? letter.note : nil) }

  func contains(_ words: [Substring]) -> Bool {
    let text = [from, to, letter.task ?? "", letter.body].joined(separator: "\n").lowercased()
    return words.allSatisfy { text.contains($0) }
  }
}

/// Two who write to each other, whoever began.
struct Pair: Hashable, Sendable {
  let one: String
  let other: String
  init(_ a: String, _ b: String) { (one, other) = a < b ? (a, b) : (b, a) }
}

/// The letters of a pair in the list: the last one says what it is about now.
struct LetterThread: Identifiable, Equatable {
  var id: Pair { last.pair }
  let last: LetterLine
  let count: Int
}

extension [LetterLine] {
  /// Newest first. The receiver's record says what became of a letter; the sender's only that it left.
  func merged(_ new: [LetterLine]) -> [LetterLine] {
    var known = Dictionary(map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    for line in new {
      if let present = known[line.id], present.letter.kind == .chat, line.letter.kind != .chat { continue }
      known[line.id] = line
    }
    return known.values.sorted { ($0.date ?? .distantPast, $0.id) > ($1.date ?? .distantPast, $1.id) }
  }

  /// Who writes to whom, those with the newest letter first.
  func threads(matching filter: String = "") -> [LetterThread] {
    let words = filter.lowercased().split(separator: " ")
    var order: [Pair] = [], found: [Pair: (last: LetterLine, count: Int)] = [:]
    for line in self where words.isEmpty || line.contains(words) {
      if let known = found[line.pair] { found[line.pair] = (known.last, known.count + 1) } else {
        order.append(line.pair)
        found[line.pair] = (line, 1)
      }
    }
    return order.compactMap { pair in found[pair].map { LetterThread(last: $0.last, count: $0.count) } }
  }
}

/// The letters of the fleet: the newest as they come, the older ones as far as somebody reads.
@MainActor @Observable
final class LetterLog {
  private(set) var lines: [LetterLine] = []
  private(set) var loaded = false
  private(set) var reachedStart = false
  private(set) var failure: String?
  @ObservationIgnored private let control: Control
  @ObservationIgnored private var cursor: String?
  @ObservationIgnored private var isReading = false
  /// The other machines have answered once.
  private(set) var hasFleet = false

  static let page = 300
  /// Only this machine's letters are told as they are written; the others' are asked for.
  private static let pause = Duration.seconds(15)

  init(control: Control) { self.control = control }

  func follow() async {
    var delay = 1.0
    // This machine answers at once, the others take seconds.
    if !hasFleet, let own = try? await control.letters(limit: Self.page, fleet: false), !own.rows.isEmpty {
      add(own.rows)
      loaded = true
    }
    while !Task.isCancelled {
      await refresh(limit: hasFleet ? 60 : Self.page)
      if !hasFleet {
        try? await Task.sleep(for: .seconds(delay))
        delay = min(delay * 2, 15)
        continue
      }
      await withTaskGroup(of: Void.self) { group in
        group.addTask { await self.listen() }
        group.addTask { try? await Task.sleep(for: Self.pause) }
        await group.next()
        group.cancelAll()
      }
    }
  }
  /// A stream that ends is taken up where it was: the reading above fills whatever was missed.
  private func listen() async {
    do {
      for try await frame in control.watchLetters(since: cursor) {
        guard case .row(let frame) = frame else { continue }
        cursor = frame.cursor
        add([frame.row])
      }
    } catch {}
    try? await Task.sleep(for: Self.pause)
  }

  private func refresh(limit: Int) async {
    do {
      let newest = hasFleet ? lines.first?.letter.ts : nil
      var answer = try await control.letters(limit: limit)
      if !hasFleet {
        hasFleet = true
        reachedStart = answer.more != true
        // The own page reaches further back than one of the whole fleet: below that one the others' letters are missing.
        if !reachedStart, let oldest = answer.rows.first.flatMap({ Time.date($0.ts) }) { lines.removeAll { ($0.date ?? .distantPast) < oldest } }
      }
      if let next = answer.cursor { cursor = next }
      var rows = answer.rows
      // After a night there are more new ones than a page: the ones between are read too.
      while let newest, let oldest = answer.rows.first?.ts, answer.more == true, oldest > newest {
        answer = try await control.letters(limit: limit, until: oldest)
        if answer.rows.first?.ts == oldest { break }
        rows += answer.rows
      }
      add(rows)
      failure = nil
    } catch {
      if Task.isCancelled { return }
      failure = Trouble.text(error)
    }
    loaded = true
  }

  /// The page before the oldest letter that is here.
  func older() async {
    guard hasFleet, !isReading, !reachedStart, let oldest = lines.last?.letter.ts else { return }
    isReading = true
    defer { isReading = false }
    do {
      let known = lines.count
      let answer = try await control.letters(limit: Self.page, until: oldest)
      add(answer.rows)
      reachedStart = answer.more != true || lines.count == known
      failure = nil
    } catch { if !Task.isCancelled { failure = Trouble.text(error) } }
  }

  private func add(_ rows: [Letter]) {
    let next = lines.merged(rows.map(LetterLine.init))
    if next != lines { lines = next }
  }
}
