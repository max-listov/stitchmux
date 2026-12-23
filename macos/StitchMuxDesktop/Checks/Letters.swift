import Foundation

extension Checks {
  /// The letters of the invented fleet, page by page, and one correspondence of them.
  @MainActor static func letters() async {
    expect(Framing.shortSender("stitchmux/codex@desk:catalog-search#1") == "desk:catalog-search", "a session signs with its program")
    expect(Framing.shortSender("former/claude@desk:catalog-search#1a") == "desk:catalog-search", "a letter from before the program was renamed too")
    expect(Framing.shortSender("stitchmux/cli@desk") == "desk:cli" && Framing.shortSender("stitchmux/app:panel@desk") == "desk:app/panel"
      && Framing.shortSender("owner") == "owner", "a program and the person are named as the daemon names them")
    expect(Party.agent("stitchmux/antigravity@a:b") == "antigravity" && Party.agent("stitchmux/cli@a") == nil && Party.agent("owner") == nil,
           "the program of who wrote")

    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives") { fleet.loaded && !fleet.sessions.isEmpty }
    let log = LetterLog(control: fleet.control)
    let following = Task { await log.follow() }
    defer { following.cancel() }
    await wait("the newest letters arrive") { log.hasFleet && log.lines.count >= LetterLog.page }
    expect(log.lines.count == LetterLog.page && !log.reachedStart, "one page of them: \(log.lines.count)")
    let threads = log.lines.threads()
    expect(threads.first?.last.from == "server:nightly-reports" && threads.first?.count == 3, "a correspondence is one row whoever wrote")
    expect(Set(threads.map(\.id)).count == threads.count, "each pair has one row")
    expect(log.lines.threads(matching: "hillshade routes").map(\.last.to) == ["desk:atlas-routes"], "found by task and by words")
    expect(threads.first { $0.last.failure != nil }?.last.to == "laptop:helper", "a letter that did not leave says so")
    await log.older()
    expect(log.reachedStart && log.lines.count == 428, "then the ones before, to the first: \(log.lines.count)")
    expect(log.lines.threads().last?.last.from == "server:log-triage", "the oldest correspondence is the last row")
    expect(log.lines.last?.fate == "withdrawn before it was read" && log.lines.last?.failure == nil && log.lines.count(where: { $0.fate != nil }) == 2,
           "a letter nobody read says why, and the others nothing")
    expect(zip(log.lines, log.lines.dropFirst()).allSatisfy { ($0.date ?? .now) >= ($1.date ?? .now) }, "newest first")

    let letters = Correspondence(pair: Pair("desk:storefront-docs", "desk:checkout-flow"), fleet: fleet)
    let reading = Task { await letters.open() }
    defer { reading.cancel() }
    await wait("a correspondence opens") { letters.loaded }
    func count() -> Int { letters.entries.count { if case .user = $0.kind { true } else { false } } }
    expect(count() == 60, "with a page of its own: \(count())")
    for _ in 0..<8 {
      letters.loadOlder()
      await wait("older letters arrive") { !letters.loadingOlder }
    }
    expect(count() == 280, "and up to its first letter: \(count())")
    expect(Set(letters.entries.map(\.id)).count == letters.entries.count, "each letter once")
    let sides = letters.entries.compactMap { entry -> Bool? in if case .user(let badge, _) = entry.kind { badge.isLeading } else { nil } }
    expect(sides.count(where: \.self) == 140, "the two write from two sides")
    let faces = letters.entries.compactMap { entry in if case .user(let badge, _) = entry.kind { badge.writer?.project } else { nil } }
    expect(faces.count == 280, "each letter has the face of its writer: \(faces.count)")
  }
}
