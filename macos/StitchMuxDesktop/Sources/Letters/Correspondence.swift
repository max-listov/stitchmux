import Foundation
import Observation

/// The letters between two sessions, read like a conversation: one writes at the left, the other at the right.
@MainActor @Observable
final class Correspondence: Feed {
  let pair: Pair
  private(set) var entries: [Entry] = []
  private(set) var loaded = false
  private(set) var loadingOlder = false
  private(set) var failure: String?
  @ObservationIgnored private let fleet: FleetStore
  @ObservationIgnored private var lines: [LetterLine] = []
  @ObservationIgnored private var reachedStart = false
  /// Letters the receiver has not been given yet.
  @ObservationIgnored private var waiting: Set<String> = []

  /// Who the two are, as the letters show them.
  @ObservationIgnored private var writers: [String: Entry.Writer] = [:]

  private static let page = 60

  init(pair: Pair, fleet: FleetStore) {
    self.pair = pair
    self.fleet = fleet
  }

  /// What the log knows is shown at once, and what came to it since.
  func take(_ known: [LetterLine]) {
    let own = known.filter { $0.pair == pair }
    guard !own.isEmpty else { return }
    let next = lines.merged(own)
    guard next != lines else { return }
    lines = next
    arrange()
  }

  /// The full address a party signed with: it names its program even when the session is gone.
  func raw(_ address: String) -> String? {
    lines.lazy.compactMap { $0.from == address ? $0.letter.from : $0.to == address ? $0.letter.to : nil }.first
  }

  func open() async {
    if !loaded { await read() }
    while !Task.isCancelled {
      await readWaiting()
      if writers != known() { arrange() }
      try? await Task.sleep(for: .seconds(4))
    }
  }
  func loadOlder() {
    guard loaded, !loadingOlder, !reachedStart, failure == nil else { return }
    loadingOlder = true
    Task { await read() }
  }

  private func read() async {
    loadingOlder = true
    do {
      // The log holds every letter down to its oldest, so what is missing is only above.
      let answer = try await fleet.control.letters(limit: Self.page, until: lines.last?.letter.ts, between: [pair.one, pair.other])
      let next = lines.merged(answer.rows.map(LetterLine.init))
      reachedStart = answer.more != true || next.count == lines.count
      lines = next
      failure = nil
    } catch { if !Task.isCancelled { failure = Trouble.text(error) } }
    loaded = true
    loadingOlder = false
    arrange()
  }

  private func readWaiting() async {
    var next: Set<String> = []
    for address in [pair.one, pair.other] {
      guard let session = fleet.session(address), let peer = session.peer, session.presence != .stopped, session.presence != .archived,
            let items = try? await fleet.control.pendingMessages(peer) else { continue }
      next.formUnion(items.map(\.messageId))
    }
    if next != waiting {
      waiting = next
      arrange()
    }
  }

  private func known() -> [String: Entry.Writer] { .init(Set([pair.one, pair.other]), fleet: fleet, besides: fleet.local) }

  private func arrange() {
    writers = known()
    let letters = lines.reversed().map { line in
      let isWaiting = line.letter.messageId.map(waiting.contains) ?? false
      let agent = Party.agent(line.letter.from)
      return Entry(id: line.id, date: line.date, kind: .user(
        .init(kind: line.failure == nil ? .letter : .unverified, label: line.from, detail: line.fate ?? (isWaiting ? "waits for its turn" : nil),
              task: line.letter.task, agent: agent, address: agent == nil ? nil : line.from, isLeading: line.from == pair.one), line.letter.body))
    }
    let top = if let failure { "Earlier letters could not be read: \(failure)" } else if reachedStart { "The first letter" } else { "Earlier letters" }
    let next = Array(letters).signed(by: writers).marked(top: top)
    if next != entries { entries = next }
  }
}
