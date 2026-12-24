import AppKit

/// Checks without a test framework, so a run needs only the Swift compiler. The daemon it talks to
/// is `scripts/desktop/fixture.ts`: the real contract, with invented sessions behind it.
@main
enum Checks {
  nonisolated(unsafe) static var failures = 0
  /// The last check that was made, for a run that goes no further.
  nonisolated(unsafe) private static var reached = "the start"
  static func expect(_ condition: Bool, _ message: String, file: String = #fileID, line: Int = #line) {
    reached = "\(file.split(separator: "/").last ?? ""):\(line)"
    guard !condition else { return }
    failures += 1
    say("FAIL \(reached): \(message)")
  }
  /// `print` keeps its words until there are many, and a run that is ended from outside takes them along.
  static func say(_ words: String) { FileHandle.standardOutput.write(Data("\(words)\n".utf8)) }

  @MainActor static func main() {
    guard ProcessInfo.processInfo.environment["STITCHMUX_DESKTOP_SOCKET"] != nil else {
      say("Run it with `bun run app:check`: without the invented daemon it would act on real sessions.")
      exit(2)
    }
    // An application runs here, not an async `main`: that one ends, and with success, as soon as a
    // click stops the run loop it waits on.
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    HiddenScreen.guardWindows()
    Task { @MainActor in
      do { try await run() } catch { expect(false, "the checks stopped: \(error)") }
      let longest = took.max { $0.value < $1.value }.map { ", the longest is \($0.key) with \($0.value.components.seconds) s" } ?? ""
      say((failures == 0 ? "All app checks passed" : "\(failures) app checks failed") + longest)
      exit(failures == 0 ? 0 : 1)
    }
    app.run()
  }
  @MainActor private static func run() async throws {
    try await part("words") {
      text()
      looks()
      try framing()
      try steps()
      attention()
      names()
      ongoing()
      gutter()
      usage()
      board()
      voice()
      quitting()
      opensAtLogin()
    }
    try await part("conversation") { try await conversation() }
    try await part("letters") { await letters() }
    try await part("logs") { await logs() }
    try await part("launching") { try await launching() }
    try await part("ongoing") { await opensOngoing() }
    try await part("plans") { try await usagePlans() }
    try await part("pages") { await keepsPages() }
    try await part("motion") { motion() }
    try await part("panes") { await panes() }
    // A popover takes the first click outside of itself, so nothing is clicked after it.
    try await part("model") { try await choosesModel() }
    try await part("contract") { try await Contract().run() }
    // The menu of that session has been answered by now.
    try await part("terminal") { try await writesToTerminal() }
    try await part("pasting") { pastes() }
  }

  private static let patience = Duration.seconds(180)
  /// A press that is never let go holds the main thread for ever, and a run ended from outside does not
  /// say where it stood. So a part that is over its time says it itself, and ends the run.
  @MainActor private static func part(_ name: String, _ check: @MainActor () async throws -> Void) async throws {
    let late = Task.detached {
      try await Task.sleep(for: patience)
      say("FAIL \(name) has not ended in \(patience.components.seconds) seconds. The last check made is \(reached), and the main thread stands at:\n\(standing())")
      exit(1)
    }
    let start = ContinuousClock.now
    defer {
      late.cancel()
      took[name] = .now - start
    }
    try await check()
  }
  @MainActor private static var took: [String: Duration] = [:]
  /// What the main thread is at.
  private static func standing() -> String {
    let (sample, answer) = (Process(), Pipe())
    sample.executableURL = URL(filePath: "/usr/bin/sample")
    sample.arguments = ["\(ProcessInfo.processInfo.processIdentifier)", "1", "-file", "/dev/stdout"]
    sample.standardOutput = answer
    sample.standardError = FileHandle.nullDevice
    do { try sample.run() } catch { return error.localizedDescription }
    let lines = String(decoding: answer.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).split(separator: "\n")
    return lines.drop { !$0.contains("Call graph") }.dropFirst().prefix(60).joined(separator: "\n")
  }

  static func text() {
    expect(Time.span(59) == "now" && Time.span(119) == "1m" && Time.span(7_300) == "2h 1m", "short spans")
    expect(Time.span(8 * 86_400 + 3_600) == "8d" && Time.span(2 * 86_400 + 3_600) == "2d 1h", "long spans")
    let noon = Date(timeIntervalSince1970: 1_800_000_000)
    expect(Time.left(until: noon + 6.9 * 86_400, now: noon) == "6d" && Time.left(until: noon + 12_000, now: noon) == "3h 20m"
      && Time.left(until: noon - 5, now: noon) == "1m", "what is left never reads as now")
    expect(Time.date("2026-01-02T03:04:05Z") != nil && Time.date("2026-01-02T03:04:05.678Z") != nil, "both forms of a date are read")
    expect(Time.date("yesterday") == nil && Time.date(nil) == nil, "what is not a date is not one")
    expect(shortPath("/Users/user/code") == "~/code" && shortPath("/Users/user") == "~" && shortPath("/opt/x") == "/opt/x", "home is short")
    expect(Amount.short(999_600) == "1M" && Amount.short(84_300) == "84k" && Amount.short(12) == "12", "token counts")
  }

  /// The share of the square that a picture covers. A mark that was not drawn is empty.
  @MainActor static func filled(_ image: NSImage) -> Double {
    guard let picture = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return 0 }
    let bitmap = NSBitmapImageRep(cgImage: picture)
    var covered = 0
    for x in 0..<bitmap.pixelsWide {
      for y in 0..<bitmap.pixelsHigh where bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > 0.5 { covered += 1 }
    }
    return Double(covered) / Double(bitmap.pixelsWide * bitmap.pixelsHigh)
  }

  @MainActor static func looks() {
    for (look, isDark) in [(NSAppearance.Name.aqua, false), (.darkAqua, true)] {
      let drums = DrumsView()
      drums.appearance = NSAppearance(named: look)
      drums.show(1234, of: 0, isStill: true)
      let digit = drums.layer?.sublayers?.last?.sublayers?.first
      let picture = digit?.contents.map { NSBitmapImageRep(cgImage: $0 as! CGImage) }
      let lit = (0..<(picture?.pixelsHigh ?? 0)).compactMap { y in picture?.colorAt(x: (picture?.pixelsWide ?? 0) / 2, y: y) }.filter { $0.alphaComponent > 0.4 }
      expect(!lit.isEmpty && lit.allSatisfy { ($0.usingColorSpace(.deviceRGB)?.redComponent ?? 0.5 > 0.5) == isDark }, "the counter is drawn for \(look.rawValue)")
    }
    expect(["the-shop", "StitchMux", "api", "a_b_c"].map(ProjectIcon.letters) == ["TS", "SM", "A", "AB"], "letters of a project")
    for name in AgentMarks.all.keys {
      expect(AgentIcon.image(name, size: 24).map(filled) ?? 0 > 0.15, "the \(name) mark is drawn in full")
    }
    let makers = ["claude-opus-5-6": "claude", "gpt-6.1": "openai", "openai/gpt-6.1": "openai", "deepseek/deepseek-v4": "deepseek", "gemini-4-pro": "gemini"]
    for (model, maker) in makers { expect(AgentIcon.maker(model) == maker, "\(model) has its maker") }
    expect(AgentIcon.maker("house-model") == nil && AgentIcon.maker("") == nil, "an unknown maker is not guessed")
    let symbols = Presence.allCases.map(\.symbol) + Place.pages.map(\.symbol)
      + API.StepKind.allCases.map(ToolLook.symbol)
      + SessionAction.allCases.map(\.symbol)
    for symbol in symbols { expect(NSImage(systemSymbolName: symbol, accessibilityDescription: nil) != nil, "macOS has the symbol \(symbol)") }
  }

  static func message(_ over: [String: Any]) throws -> Message {
    var value: [String: Any] = ["id": "1:0", "seq": 1, "role": "user", "kind": "message", "done": true, "text": "hello"]
    for absent in ["createdAt", "title", "toolName", "toolCallId", "status", "rawType", "result", "input", "image", "usage",
                    "resultText", "doneAt", "agent"] { value[absent] = NSNull() }
    value.merge(over) { $1 }
    return try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: value))
  }

  static func framing() throws {
    func badge(_ over: [String: Any]) throws -> Entry.Badge? {
      if case .user(let badge, _) = Framing.entries(try message(over)).first?.kind { badge } else { nil }
    }
    expect(try badge([:])?.kind == .you, "a plain message is yours")
    let envelope: [String: Any] = ["kind": "session-letter", "body": "hi", "from": "stitchmux/claude@desk:helper#0a", "task": "t",
      "peer": NSNull(), "application": NSNull(), "channel": NSNull(), "attributedAuthor": NSNull(), "onBehalfOf": NSNull(), "messageId": NSNull(),
      "reply": NSNull(), "delivery": NSNull()]
    let letter = try badge(["envelope": envelope, "sender": ["verdict": "session-letter", "reason": ""]])
    expect(letter?.kind == .letter && letter?.address == "desk:helper" && letter?.agent == "claude" && letter?.task == "t", "a letter names its sender")
    expect(letter?.said.hasPrefix("Letter from desk:helper") == true, "and says so in words where there is no picture")
    let forged = try badge(["envelope": envelope, "sender": ["verdict": "unverifiable", "reason": "no record"]])
    expect(forged?.kind == .unverified && forged?.detail == "no record", "a letter without a record is marked")
    func note(_ line: Any) -> [String: Any] { ["type": "note", "note": ["kind": "reminder", "text": "remember"], "line": line] }
    let mixed = Framing.entries(try message(["parts": [note("remember"), ["type": "text", "text": "Go"], ["type": "pasted", "text": "a log"], note(NSNull())]]))
    expect(mixed.map(\.text) == ["remember", "Go\na log"] && Set(mixed.map(\.id)).count == 2, "a harness's note is not a person's words, and a paste is")
    if case .notice = mixed.first?.kind {} else { expect(false, "a note is a line of its own") }
    let failed = Framing.entries(try message(["role": "tool", "kind": "tool_call", "toolName": "Bash", "status": "error"])).first
    if case .tool(let tool) = failed?.kind { expect(tool.state == .failed, "a failed step says so") } else { expect(false, "a call is a step") }
  }

  /// How steps become lines: what is counted, what stays open, and when a turn's files are listed.
  @MainActor static func steps() throws {
    func group(_ rows: [Entry]) -> StepGroup? { rows.lazy.compactMap { if case .steps(let group) = $0.kind { group } else { nil } }.first }
    func entries(_ list: [[String: Any]]) throws -> [Entry] {
      try list.enumerated().flatMap { index, over in
        Framing.entries(try message(["id": "\(index):0", "seq": index + 1].merging(over) { $1 }))
      }
    }
    func tool(_ name: String, _ kind: String, _ over: [String: Any] = [:]) -> [String: Any] {
      ["role": "tool", "kind": "tool_call", "toolName": name, "text": "x", "step": ["kind": kind, "subject": NSNull()]].merging(over) { $1 }
    }

    // What runs now is the line itself; opened, the steps come under it and the activity goes below them.
    let running = try entries([[:], tool("Read", "read"), tool("Bash", "command", ["done": false])])
    var arrangement = Arrangement()
    let live = arrangement.rows(running, detail: .grouped, isWorking: true, since: .now)
    expect(live.count == 2 && group(live)?.activity?.words == "Running a command", "the running step names the line")
    arrangement.toggle(live[1].id)
    let opened = arrangement.rows(running, detail: .grouped, isWorking: true, since: .now)
    expect(opened.count == 5 && opened[2].isNested && group(opened)?.activity == nil, "an open group shows its steps")
    if case .activity = opened.last?.kind {} else { expect(false, "what runs is said under them") }
    let earlier = [Entry(id: "older", date: nil, kind: .reasoning("before", streaming: false))] + running.dropFirst()
    expect(group(arrangement.rows(earlier, detail: .grouped, isWorking: true, since: nil))?.isOpen == true, "a group that grows upwards stays open")
    try shared()
    try days()
    expect(Time.running(49) == "49s" && Time.running(1009) == "16m 49s" && Time.running(4380) == "1h 13m 0s", "a running clock")

    let layout = EntryLayout()
    let long = try entries([["text": Array(repeating: "A line of its own", count: 40).joined(separator: "\n")], ["text": "Short"]])
    let cut = layout.card(long[0], 700)
    expect(cut.isCut && cut.text == EntryLayout.cut, "a long message is cut")
    let before = layout.height(long[0], width: 760)
    layout.expanded.insert(long[0].id)
    expect(!layout.card(long[0], 700).isCut && layout.height(long[0], width: 760) > before * 2, "opened, it is shown whole")
    expect(layout.card(long[1], 700).width < 120 && !layout.card(long[1], 700).isLong, "a short message is as wide as its words")
  }

  /// Conversations and the rows they are shown as: the same file holds the shared client to them.
  @MainActor static func shared() throws {
    guard let path = ProcessInfo.processInfo.environment["STITCHMUX_DESKTOP_STEPS"],
          let cases = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(filePath: path))) as? [[String: Any]], !cases.isEmpty
    else { return expect(false, "the shared conversations are there") }
    func told(_ row: Entry) -> String {
      switch row.kind {
      case .steps(let group): return "steps: \(group.activity?.words ?? group.summary)"
      case .activity(let now): return "activity: \(now.words)"
      case .changes(let changes):
        return "changes: " + changes.files.map { "\($0.path) +\($0.added ?? 0) -\($0.removed ?? 0)" }.joined(separator: ", ")
      case .user(_, let text): return "user: \(text)"
      case .assistant(let text, _): return "assistant: \(text)"
      case .reasoning(let text, _): return "\(row.isNested ? "  " : "")reasoning: \(text)"
      case .notice(let text, _): return "\(row.isNested ? "  " : "")notice: \(text)"
      case .tool(let tool):
        let state = switch tool.state { case .running: "running"; case .done: "ok"; case .failed: "failed"; case .interrupted: "interrupted" }
        return "\(row.isNested ? "  " : "")tool: \(tool.name) \(state)"
      case .picture, .mark, .day: return "\(row.kind)"
      }
    }
    for one in cases {
      let messages = one["messages"] as? [[String: Any]] ?? []
      let entries = try messages.enumerated().flatMap { Framing.entries(try message(["id": "\($0):0", "seq": $0 + 1, "text": "Hello"].merging($1) { $1 })) }
      var arrangement = Arrangement()
      for id in one["open"] as? [String] ?? [] { arrangement.toggle(id) }
      let rows = arrangement.rows(entries, detail: Detail(rawValue: one["detail"] as? String ?? "grouped") ?? .grouped,
                                  isWorking: one["working"] as? Bool ?? false, since: nil)
      expect(rows.map(told) == one["rows"] as? [String], "\(one["name"] ?? ""): \(rows.map(told))")
    }
  }

  static func session(_ name: String, _ over: [String: Any] = [:]) -> Session {
    var row: [String: Any] = ["name": name, "running": true, "archived": false, "sleeping": false, "pinned": false, "state": "idle", "stale": [String](),
                              "context": Dictionary(uniqueKeysWithValues: ["text", "usedTokens", "limitTokens", "percent", "rawLimitTokens", "window"].map { ($0, NSNull()) }),
                              "uptime": ["text": NSNull(), "seconds": NSNull()]]
    for key in ["agent", "dir", "uuid", "rc", "atPrompt", "waitingFor", "lifecycleError", "model", "modelId", "modelReason", "staleUnknown", "role",
                "turnStartedAt", "account", "planLimits", "costUsd", "envFile", "createdAt", "lastMessage", "letters", "tmux"] { row[key] = NSNull() }
    row.merge(over) { $1 }
    let read = try! JSONDecoder().decode(SessionRow.self, from: JSONSerialization.data(withJSONObject: row))
    return Session(machine: "desk", row: read, live: nil, project: nil, isLocal: true)
  }

  /// A session whose turn is over while its tests run has not stopped.
  static func ongoing() {
    let started = Date(timeIntervalSince1970: 1_000_000)
    func work(_ background: [[String: Any]], _ runs: Any) -> [String: Any] { ["ongoing": ["background": background, "runs": runs, "releases": [Any]()]] }
    let command: [String: Any] = ["id": "a", "kind": "command", "title": "Run the gate", "command": "make check", "startedAt": Time.iso(started + 60)]
    let run: [String: Any] = ["id": "r", "label": "gate", "kind": "gate", "project": NSNull(), "state": "running", "place": NSNull(),
                              "startedAt": Time.iso(started), "finishedAt": NSNull(), "step": "test", "steps": NSNull(), "completedSteps": 11, "totalSteps": 15,
                              "percent": 95, "expectedAt": Time.iso(started + 100), "workId": NSNull()]
    let unmeasured: [String: Any] = ["completedSteps": NSNull(), "totalSteps": NSNull(), "percent": NSNull(), "expectedAt": NSNull()]
    let failed = run.merging(["state": "failed", "finishedAt": Time.iso(started + 30), "percent": NSNull()]) { $1 }
    let waits = run.merging(unmeasured.merging(["state": "waiting", "place": 2]) { $1 }) { $1 }
    expect(session("a", work([], [failed])).presence == .idle, "a run that failed is over")
    expect(session("a", work([], [failed])).ongoing?.runs?.first?.figures(now: started + 60) == "Failed at test", "a failure names its step")
    expect(session("a", work([], [waits])).ongoing?.runs?.first?.figures(now: started) == "Waits for a place, no. 2 in line", "a run in line is not a running one")
    expect(session("a", work([], [run.merging(unmeasured) { $1 }])).ongoing?.runs?.first?.figures(now: started) == "", "what is not measured is not zero")
    let joined = session("a", work([command], [run.merging(["workId": "a"]) { $1 }, failed.merging(["id": "f"]) { $1 }])).ongoing?.lines ?? []
    expect(joined.map(\.title) == ["gate", "Run the gate"] && joined.last?.run?.id == "r", "a run and the command it runs in are one line")
    expect(session("a", work([], NSNull())).presence == .idle, "nothing in the background is idle")
    let busy = session("a", work([command], [run]))
    expect(busy.presence == .background && busy.presence.isBusy && busy.ongoing?.since == started, "work in the background is not idle, and counts from its first")
    expect(session("a", work([command], [run]).merging(["state": "working"]) { $1 }).presence == .working, "a turn comes before what it left behind")
    expect(session("a", work([command], [run]).merging(["running": false]) { $1 }).presence == .stopped, "a stopped session runs nothing")
    func brief(_ background: Any, _ runs: Any) -> String? { session("a", ["ongoing": ["background": background, "runs": runs, "releases": [Any]()]]).brief?.text }
    let measured = run.merging(["workId": "a"]) { $1 }
    expect(brief([command], [measured]) == "gate · 95%", "a list names the run and how far it is")
    expect(brief([command], [failed, waits, measured]) == "gate · 95% +1", "the most telling comes first, what failed is not counted")
    expect(brief([Any](), [run.merging(["label": "shop-gate", "project": "shop"]) { $1 }]) == "gate · 95%", "a run does not repeat its project")
    expect(brief([Any](), [waits]) == "gate · waits, no. 2", "a run in line says its place")
    expect(brief([command], NSNull()) == "Run the gate", "without a run the work gives its name")
    expect(brief(NSNull(), [Any]()) == nil && session("a", ["ongoing": ["background": NSNull(), "runs": [Any](), "releases": [Any]()]]).ongoing?.unknown != nil, "what is not known is not nothing")
    releases(run, command)
    expect(session("a", work([command], [run]).merging(["state": "working"]) { $1 }).brief == nil, "a turn speaks for itself")
    let known = busy.ongoing?.runs?.first
    expect(known?.figures(now: started + 85) == "11/15 · 95% · ~15s left", "a run tells how far it is")
    expect(known?.figures(now: started + 200) == "11/15 · 95%", "a late run promises no end")
  }

  /// A release is told by its stage, before the runs and the watches of its session.
  static func releases(_ run: [String: Any], _ command: [String: Any]) {
    let release = run.merging(["id": "v", "label": "shop 1.2.0", "kind": "release", "project": "shop", "step": "ci", "completedSteps": 2,
                               "totalSteps": 10, "percent": NSNull(), "expectedAt": NSNull()]) { $1 }
    func with(_ releases: Any) -> Session { session("a", ["ongoing": ["background": [command], "runs": [run], "releases": releases]]) }
    let busy = with([release])
    expect(busy.brief?.text == "Release 1.2.0 · 3/10 +2", "a list names the release and its stage")
    expect(busy.ongoing?.lines.map(\.title) == ["Release shop 1.2.0", "gate", "Run the gate"], "a release stands before its runs")
    expect(busy.ongoing?.lines.first?.run?.share == 0.2, "the bar of a release is of the stages that are done")
    let stopped = release.merging(["state": "failed"]) { $1 }
    expect(with([stopped]).brief?.text == "gate · 95% +1", "a release that stopped does not go on")
    expect(with([stopped]).ongoing?.lines.first?.run?.figures(now: Date()) == "Failed at ci", "a release names the stage it stopped at")
    expect(with(NSNull()).ongoing?.unknown == "Whether a release goes on could not be read", "an unread journal is not an empty one")
  }

  @MainActor static func gutter() {
    for width in stride(from: CGFloat(300), through: 1400, by: 50) {
      let (x, inner) = EntryLayout.content(width)
      expect(x >= EntryLayout.margin && x + inner <= width - EntryLayout.gutter, "words stay clear of the button at \(width)")
    }
  }

  static func names() {
    func own(_ name: String, _ profile: String? = nil, _ dir: String = "/code/api") -> Session {
      session(name, ["agent": "claude", "dir": dir].merging(profile.map { ["profile": $0] } ?? [:]) { $1 })
    }
    let known = [own("api"), own("api-p2", "2"), own("api-2-p2", "2"), own("api-3-p2", "2"), own("api-p3", "3"), own("api-docs"), own("web-p2", "2", "/code/web")]
    func next(_ folder: String, _ profile: String = "default", after source: String? = nil, taken: Set<String> = []) -> String {
      SessionName.next(Launch(machine: "desk", folder: folder, agent: "claude", profile: profile), after: source, sessions: known, taken: taken)
    }
    expect(next("/code/api", "2", after: "api-3-p2") == "api-4-p2", "one more worker takes the next number")
    expect(next("/code/api", "2", after: "api-p2", taken: ["api-4-p2"]) == "api-5-p2", "a name being created is taken")
    expect(next("/code/api", after: "api") == "api-2", "without a mark the number is last")
    expect(next("/code/api", "3") == "api-2-p3", "a folder gives the stem, the profile its mark")
    expect(next("/code/web", "3") == "web-p3", "the first name of a profile needs no number")
    expect(next("/code/My Shop") == "my-shop", "an unknown folder gives its own name")
    expect(SessionName.parts("api-2", profile: "2").stem == "api", "a number is not the mark of a profile")
  }

  static func attention() {
    var watch = AttentionWatch()
    func waiting(_ names: String...) -> [Session] { names.map { session($0, ["state": "prompt"]) } }
    expect(watch.take(waiting("a")).new.isEmpty, "those who waited before the start are not news")
    let next = watch.take(waiting("a", "b"))
    expect(next.new.map(\.name) == ["b"] && next.over.isEmpty, "a new question is told once")
    expect(watch.take(waiting("b")).over == ["desk:a"], "an answered question is withdrawn")
  }

  static func board() {
    var board = Board()
    board.show("a")
    expect(board.panes == ["a"] && board.focus == "a" && board.next(1) == nil, "one session is one pane")
    board.open("b", .right, of: "a")
    board.open("c", .below, of: "b")
    expect(board.columns.map(\.panes) == [["a"], ["b", "c"]] && board.focus == "c", "panes open beside and below")
    expect(board.widths == [0.5, 0.5] && board.columns[1].heights == [0.5, 0.5], "the room is shared")
    board.show("d")
    expect(board.columns.map(\.panes) == [["a"], ["b", "d"]], "a session takes the focused pane")
    board.show("a")
    expect(board.panes.count == 3 && board.focus == "a", "a session that is there only gets the focus")
    board.open("d", .left, of: "a")
    expect(board.columns.map(\.panes) == [["d"], ["a"], ["b"]], "a pane moves and leaves no empty column")
    board.replace("d", with: "b")
    expect(board.columns.map(\.panes) == [["b"], ["a"], ["d"]], "two panes change places")
    expect(board.next(1) == "a" && board.next(-1) == "d", "the next pane goes around")
    board.resize(widths: [0.5, 0.3, 0.2])
    let kept = (try? JSONEncoder().encode(board)).flatMap { try? JSONDecoder().decode(Board.self, from: $0) }
    expect(kept == board, "the board is remembered as it was")
    board.remove("b")
    expect(board.focus == "a" && board.widths.count == 2, "a neighbour takes over the focus")
    board.remove("a")
    board.remove("d")
    expect(board.focus == nil && board.panes.isEmpty, "the last pane leaves nothing")
    let size = CGSize(width: 400, height: 300)
    expect(Board.edge(at: CGPoint(x: 10, y: 150), in: size) == .left && Board.edge(at: CGPoint(x: 390, y: 150), in: size) == .right
      && Board.edge(at: CGPoint(x: 200, y: 5), in: size) == .above && Board.edge(at: CGPoint(x: 200, y: 295), in: size) == .below
      && Board.edge(at: CGPoint(x: 200, y: 150), in: size) == nil, "a drop goes to the nearest edge or into the middle")
  }

  static func voice() {
    expect(VoiceNote.read("Run gv --help first") == nil, "a command is not a recording")
    expect(VoiceNote.read("Look at gv k3m9x2p7 please") == nil && VoiceNote.read("as said in gv k3m9x2p7") == nil, "a mention in a sentence stays a sentence")
    let plain = VoiceNote.read("Make it wider.\ngv k3m9x2p7")
    expect(plain?.notes == [.init(id: "k3m9x2p7", frames: 0, hasVideo: false)] && plain?.parts == [.text("Make it wider.")], "the last line names the recording")
    let marked = VoiceNote.read("This ⟦1⟧ and that ⟦2⟧ here.\n⟦1–2⟧ gv k3m9x2p7\n\nAlso ⟦1⟧ ⟦1⟧ gv aaaabbbb\nBye")
    expect(marked?.notes.map(\.frames) == [2, 1] && marked?.notes.map(\.id) == ["k3m9x2p7", "aaaabbbb"], "every recording has its pictures")
    let marks = marked?.parts.compactMap { part in if case .mark(_, let number, let note) = part { "\(note) \(number ?? 0)" } else { nil } }
    expect(marks == ["k3m9x2p7 1", "k3m9x2p7 2", "aaaabbbb 1"], "a mark belongs to the recording it was said in: \(marks ?? [])")
    expect(marked?.parts.last == .text("\n\nBye"), "what was typed after it stays")
    let video = VoiceNote.read("Look ⟦▶⟧ now\n⟦▶⟧ ⟦1–7⟧ gv k3m9x2p7")
    expect(video?.notes == [.init(id: "k3m9x2p7", frames: 7, hasVideo: true)], "a screen video is known")
  }

  /// Nothing is asked of macOS here: what is turned on is counted.
  @MainActor static func opensAtLogin() {
    let suite = "StitchMux.Checks.\(ProcessInfo.processInfo.processIdentifier).Login"
    guard let memory = UserDefaults(suiteName: suite) else { return expect(false, "a memory of its own") }
    defer { memory.removePersistentDomain(forName: suite) }
    var turnedOn = 0
    func launch(isInstalled: Bool = true, refused: Bool = false) {
      LoginItem.setOnce(defaults: memory, isInstalled: isInstalled) {
        if refused { throw CancellationError() }
        turnedOn += 1
      }
    }
    launch(isInstalled: false)
    launch(refused: true)
    expect(turnedOn == 0, "a build for development does not open at login")
    launch()
    expect(turnedOn == 1, "an installed app does, also when macOS refused before")
    launch()
    expect(turnedOn == 1, "and is not turned on again: \(turnedOn)")
  }

  @MainActor static func quitting() {
    var left = 0
    let quitting = Quitting { left += 1 }
    expect(quitting.reply(to: .menu) == .terminateCancel && left == 1, "⌘Q closes the window and the app stays")
    expect(quitting.reply(to: .event(sender: "com.apple.dock")) == .terminateCancel && left == 2, "so does Quit in the Dock")
    expect(quitting.reply(to: .event(sender: "com.apple.loginwindow")) == .terminateNow && quitting.reply(to: .event(sender: nil)) == .terminateNow
      && left == 2, "logging out, an update and a script end the app at once")
    let item = quitting.options().submenu?.items.first
    expect(item?.title == "Quit Completely" && item?.keyEquivalentModifierMask == [.command, .option], "the way out for good")
  }

  @MainActor static func wait(_ what: @autoclosure () -> String, file: String = #fileID, line: Int = #line, until done: () -> Bool) async {
    for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(50)) }
    expect(done(), what(), file: file, line: line)
  }

  /// A click where the pointer is: what lies over the view takes it. It comes through the queue of the application, as
  /// that of a person does. macOS 27 loses one press in ten that is handed to the window past the queue.
  @MainActor static func click(_ view: NSView, in window: NSWindow) {
    click(view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil), in: window)
  }
  @MainActor static func click(_ place: NSPoint, in window: NSWindow) {
    func event(_ type: NSEvent.EventType) -> NSEvent? {
      NSEvent.mouseEvent(with: type, location: place, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                         windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
    }
    guard let down = event(.leftMouseDown), let up = event(.leftMouseUp) else { return }
    NSApp.postEvent(down, atStart: false)
    NSApp.postEvent(up, atStart: false)
  }

  /// While a width is dragged only the rows in sight are measured, and once it is let go the others are.
  @MainActor static func measuresEveryRow(_ controller: ConversationController?, in window: NSWindow) async {
    guard let view = controller?.view, let table = view.descendants.lazy.compactMap({ $0 as? NSTableView }).first,
          let columns = window.contentView?.descendants.lazy.compactMap({ $0 as? NSSplitView }).first(where: { view.isDescendant(of: $0) })
    else { return expect(false, "there is a table in a column") }
    func stale() -> Int {
      (0..<table.numberOfRows).count { abs((table.delegate?.tableView?(table, heightOfRow: $0) ?? 0) - table.rect(ofRow: $0).height) > 0.5 }
    }
    await wait("the column has come out") { columns.arrangedSubviews[2].frame.width >= 380 }
    let edge = columns.arrangedSubviews[1].frame.maxX
    let isPressed = ConversationTable.isPressed
    for place in [edge - 140, edge] {
      ConversationTable.isPressed = { true }
      // A column that has just come out puts its edge back once more when it is done.
      await wait("the edge of the column moves: it is at \(columns.arrangedSubviews[1].frame.maxX) of \(place), \(columns.arrangedSubviews.map(\.frame.width)) wide") {
        if abs(columns.arrangedSubviews[1].frame.maxX - place) > 1 {
          columns.setPosition(place, ofDividerAt: 1)
          columns.layoutSubtreeIfNeeded()
        }
        return abs(columns.arrangedSubviews[1].frame.maxX - place) <= 1
      }
      await wait("a drag does not measure every row") { stale() > 0 }
      ConversationTable.isPressed = isPressed
      await wait("every row has the height of its width") { stale() == 0 }
    }
  }

  /// "Show more" of a letter opens it, and "Show less" folds it again.
  @MainActor static func opensLongMessage(_ controller: ConversationController?, in window: NSWindow) async {
    // What an empty conversation says lies over the messages, and must let a click through whatever it showed.
    let overlay = controller?.view.descendants.first { $0 is PassiveHost<ConversationEmpty> }
    expect(overlay != nil && overlay?.hitTest(NSPoint(x: overlay?.frame.midX ?? 0, y: overlay?.frame.midY ?? 0)) == nil, "the overlay takes no click")
    guard let table = controller?.view.descendants.lazy.compactMap({ $0 as? NSTableView }).first else { return expect(false, "there is a table") }
    // A row kept for another message has a button too, and stands nowhere.
    func button(_ title: String) -> NSButton? {
      table.descendants.lazy.compactMap { $0 as? NSButton }.first { $0.title == title && !$0.isHiddenOrHasHiddenAncestor && table.row(for: $0) >= 0 }
    }
    expect(controller?.find("Half-even", backwards: true) == true, "a long message is there")
    await wait("it is open") { button("Show less") != nil }
    for title in ["Show less", "Show more"] {
      // The session works: a row drawn again meanwhile has another button, and new words at the end
      // may have scrolled it away.
      var target: NSButton?, over: NSView?
      for _ in 0..<40 {
        for row in 0..<table.numberOfRows where button(title) == nil {
          table.scrollRowToVisible(row)
          table.layoutSubtreeIfNeeded()
        }
        target = button(title)
        target?.scrollToVisible(target?.bounds ?? .zero)
        try? await Task.sleep(for: .milliseconds(80))
        guard let target, table.row(for: target) >= 0, let frame = window.contentView?.superview else { continue }
        over = frame.hitTest(frame.convert(target.convert(NSPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil), from: nil))
        if over === target { break }
      }
      guard let button = target else { return expect(false, "\(title) is there") }
      expect(over === button, "nothing lies over \(title): \(over.map { "\(type(of: $0)) of row \(table.row(for: $0)) at \($0.convert($0.bounds, to: nil))" } ?? "nothing"), it is in row \(table.row(for: button)) at \(button.convert(button.bounds, to: nil))")
      let row = table.row(for: button)
      let before = table.rect(ofRow: row).height
      click(button, in: window)
      for _ in 0..<40 where table.rect(ofRow: row).height == before { try? await Task.sleep(for: .milliseconds(50)) }
      let after = table.rect(ofRow: row).height
      expect(title == "Show less" ? after < before : after > before, "\(title) changes the message: \(before) → \(after)")
    }
  }

  /// The window with several conversations at once, by the calls its menus and drags make.
  @MainActor static func panes() async {
    let suite = "StitchMux.Checks"
    let memory = UserDefaults(suiteName: suite) ?? .standard
    memory.removePersistentDomain(forName: suite)
    defer { memory.removePersistentDomain(forName: suite) }
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives") { fleet.loaded && !fleet.sessions.isEmpty }
    let main = MainWindow(fleet: fleet, notifier: Notifier(), navigation: Navigation(defaults: memory))
    fleet.onChange = { main.follow() }
    let window = main.prepare()
    window.setContentSize(NSSize(width: 1500, height: 900))
    HiddenScreen.show(window)
    let names = ["desk:checkout-flow", "desk:catalog-search", "desk:scratch"]
    main.go(.session(names[0]))
    let first = main.board?.conversation(names[0])
    await wait("the first conversation opens") { first?.conversation.loaded == true }
    main.open(names[1], .right)
    main.open(names[2], .below)
    await wait("all three are read at once") {
      names.allSatisfy { main.board?.conversation($0)?.conversation.loaded == true }
    }
    expect(main.board?.conversation(names[0]) === first && first?.view.window === window, "a pane that stays is not built again")
    // The keyboard comes with the composer of the pane, which is made a little later than its messages.
    await wait("the new pane has the focus") { main.navigation.place == .session(names[2]) }

    // Search opens the long message and then the steps its words are hidden in, and every row stays in its place.
    for words in ["Half-even", "drop-copy"] {
      expect(first?.find(words, backwards: true) == true, "\(words) is found")
      try? await Task.sleep(for: .milliseconds(300))
    }
    let table = first?.view.descendants.lazy.compactMap { $0 as? NSTableView }.first
    var (rows, astray) = (0, 0)
    table?.enumerateAvailableRowViews { view, row in
      rows += 1
      if view.frame != table?.rect(ofRow: row) { astray += 1 }
    }
    expect(rows > 3 && astray == 0, "\(astray) of \(rows) rows are out of place")
    expect(table?.descendants.contains { ($0 as? NSTextField)?.stringValue.contains("scripts/drop-copy.py") == true } == true, "the found step is shown")
    await wait("and the keyboard") { (window.firstResponder as? NSView).flatMap { main.board?.pane(holding: $0) } == names[2] }
    let field = first?.view.descendants.first { $0 is ComposerField }
    expect(window.makeFirstResponder(field), "another composer takes the keyboard")
    await wait("the focus follows the keyboard") { main.navigation.place == .session(names[0]) && main.current?.id == names[0] }
    main.go(.usage)
    main.go(.session(names[1]))
    expect(main.navigation.board.panes == names, "a page over the panes does not lose them")
    main.go(.sessions)
    expect(main.peek?.item.isCollapsed == true, "nothing is beside the list until a session is chosen")
    main.navigation.picked = [names[2]]
    await wait("the chosen session opens beside the list") { main.peek?.item.isCollapsed == false && main.peek?.controller?.conversation.loaded == true }
    expect(main.navigation.place == .sessions && main.current?.id == names[2], "the list stays, and the menus act on that session")
    main.navigation.picked = [names[0]]
    let bar = { window.toolbar?.items.map(\.itemIdentifier.rawValue) ?? [] }
    expect(bar().suffix(2) == ["list-peek-whole", "list-peek-close"], "the title bar over it shows it whole and closes it")
    await wait("another one takes its place") { main.peek?.id == names[0] && main.peek?.controller?.conversation.loaded == true }
    await measuresEveryRow(main.peek?.controller, in: window)
    await opensLongMessage(main.peek?.controller, in: window)
    await leafs(main.peek?.controller)
    func offered() -> [String] { window.toolbar?.items.map(\.itemIdentifier.rawValue).filter { $0.hasPrefix("list.") } ?? [] }
    expect(offered() == ["list.sleep", "list.restart", "list.stop"], "the title bar offers what applies to the chosen one: \(offered())")
    main.navigation.picked = [names[0], names[1]]
    expect(main.peek?.id == names[0], "several chosen leave it as it is")
    main.navigation.picked = []
    await wait("it closes and follows nothing") { main.peek?.item.isCollapsed == true && main.peek?.controller == nil }
    expect(!bar().contains { $0.hasPrefix("list-peek") }, "and its title goes with it")
    expect(offered().isEmpty, "and nothing when none is chosen")
    main.navigation.picked = [names[1]]
    main.go(.session(names[1]))
    expect(main.peek?.controller == nil, "a conversation is shown once")
    await wait("and is still followed") { main.board?.conversation(names[1])?.conversation.loaded == true }
    let again = MainWindow(fleet: fleet, notifier: Notifier(), navigation: Navigation(defaults: memory))
    expect(again.navigation.board == main.navigation.board && again.navigation.place == .session(names[1]), "the panes are remembered")
    main.close()
    expect(main.window == nil, "Quit closes the window")
    fleet.onChange = {}
  }

  /// The dots flow into each other, and a shimmer runs only while it is seen.
  @MainActor static func motion() {
    let steps = stride(from: 0.0, through: 1, by: 0.01).map(ActivityMark.light)
    expect(zip(steps, steps.dropFirst()).allSatisfy { abs($0 - $1) < 0.05 }, "the light has no steps")
    expect(abs(ActivityMark.light(0) - ActivityMark.light(1)) < 0.001, "and none where its round ends")
    expect(ActivityMark.light(0.875) > 0.4 && ActivityMark.light(0.125) > 0.4, "between two dots both are lit")
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 100), styleMask: .borderless, backing: .buffered, defer: true)
    let row = NSView(frame: NSRect(x: 0, y: 0, width: 200, height: 100))
    window.contentView?.addSubview(row)
    expect(RowTip.isOnTop(row, at: NSPoint(x: 20, y: 20)), "a row gives its tooltip where it is seen")
    let cover = NSView(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
    window.contentView?.addSubview(cover)
    expect(!RowTip.isOnTop(row, at: NSPoint(x: 20, y: 20)), "and none through the composer that lies over it")
    expect(RowTip.isOnTop(row, at: NSPoint(x: 20, y: 60)), "but does above the composer")
    [row, cover].forEach { $0.removeFromSuperview() }
    let shimmer = Shimmer()
    window.contentView?.addSubview(shimmer)
    expect(shimmer.isMoving != Motion.isReduced, "a shimmer moves unless less motion is asked for")
    shimmer.isHidden = true
    expect(!shimmer.isMoving, "and rests when what it stood for is there")
  }

  /// One more session beside one that is there, and a refusal.
  @MainActor static func launching() async throws {
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives again") { fleet.loaded && !fleet.accounts.isEmpty }
    let launcher = Launcher(fleet: fleet)
    await launcher.load()
    guard let source = fleet.sessions.first(where: { $0.name == "notes-sync" }) else { return expect(false, "the invented session is there") }
    let launch = launcher.like(source)
    expect(launch.profile == "default", "a copy runs under the same profile")
    expect(source.contextWord == "Compacted" && source.contextPercent == nil, "a context without a number is said in a word")
    expect(launch.folder == source.row.dir && launch.agent == source.agent && launch.name == "notes-sync-2", "the copy is of the same kind")
    expect(launcher.people.contains { $0.id == "claude/personal" && $0.used != nil }, "a profile shows what is used of its plan")
    expect(launcher.people.contains { $0.id == launcher.usual }, "the first choice is somebody who works here")
    expect(launcher.people("claude", on: fleet.local).first { $0.profile == "personal" }?.windows.isEmpty == false, "the sheet shows the windows of the plan a profile spends")
    _ = try await fleet.control.rename(profile: "default", to: "1", label: "Main")
    await launcher.load()
    expect(launcher.names("claude", on: fleet.local).first == "1" && !launcher.names("claude", on: fleet.local).contains("default"), "the agent's own login goes by the name it was given")
    expect(launcher.people("claude", on: fleet.local).first?.title == "Main", "and is shown by its label")
    let out = fleet.accounts.flatMap(\.profiles).filter { $0.signedOutAt != nil }.map(\.machine)
    expect(!out.isEmpty && out.allSatisfy { launcher.people("codex", on: $0).contains(where: \.isSignedOut) }
      && !launcher.people("codex", on: fleet.local).contains(where: \.isSignedOut), "a profile that is signed out says so, and only there")
    if let own = launcher.people("claude", on: fleet.local).first {
      expect(launcher.profile(of: own, on: "studio") == "default", "another machine calls the same login its own way")
    }
    _ = try await fleet.control.rename(profile: "1", to: "default", label: nil)
    await launcher.load()
    let more = launcher.more(in: "storefront")
    let busiest = fleet.sessions.first { $0.name == "checkout-flow" }
    expect(more?.folder == busiest?.row.dir && more?.profile == busiest?.profile, "one more session of a project is as the one that works there")
    expect(more.map { name in fleet.sessions.allSatisfy { $0.name != name.name } } == true, "and has a name of its own")
    expect(launcher.more(in: "nowhere") == nil, "a project nobody works in has none to follow")
    expect(busiest?.contextFill == "84k/200k", "the fill of a context is said in tokens")
    let address = try await launcher.start(launch)
    expect(fleet.session(address)?.row.dir == source.row.dir && launcher.starting.isEmpty, "the new session is there when the start returns")
    expect(launcher.like(source).name == "notes-sync-3", "the next copy has the next number")
    do {
      _ = try await launcher.start(launch)
      expect(false, "a taken name is refused")
    } catch { expect(launcher.starting.isEmpty, "a refused start is over") }
    if let peer = fleet.session(address)?.peer { try await fleet.control.remove(peer) }
  }

  /// One conversation the way a person has it: read, scrolled to its start, answered.
  @MainActor static func conversation() async throws {
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives") { fleet.loaded && !fleet.sessions.isEmpty }
    await wait("the accounts arrive") { !fleet.accounts.isEmpty }
    let standings = AccountStanding.all(fleet.accounts, sessions: fleet.sessions)
    let used = Set(fleet.sessions.filter { $0.row.running && !$0.row.sleeping }.map(\.id))
    for account in fleet.accounts where account.sessions.contains(where: used.contains) {
      let shown = standings.first { $0.id == account.id }
      let live = account.limits?.windows.filter { !$0.isOver() } ?? []
      expect(shown != nil && shown?.windows.isEmpty == live.isEmpty, "the panel shows the limits of \(account.label), however little is used")
    }
    struct Window: LimitWindow { let key: String; let percent: Double; var scope: String?; var label: String?; var windowMinutes: Int64?; var resetsAt: String? }
    expect([Window(key: "a", percent: 59, scope: "One"), .init(key: "b", percent: 0, scope: "One"), .init(key: "c", percent: 100, scope: "Two")].tightest?.key == "a",
           "a family of models that has run out leaves the other")
    expect([Window(key: "all", percent: 34), .init(key: "one", percent: 100, scope: "One")].tightest?.key == "all"
      && [Window(key: "all", percent: 100), .init(key: "one", percent: 0, scope: "One")].tightest?.key == "all", "a window over every model decides for all of them")
    var providers: [String?] = []
    for standing in standings where providers.last != standing.account.provider { providers.append(standing.account.provider) }
    expect(providers == ["claude", "chatgpt", "antigravity"], "accounts stand by provider: \(providers.compactMap { $0 })")
    let groups = SessionGroup.all(fleet.sessions, by: .project)
    expect(groups.first { $0.title == "atlas" }?.face?.picture != nil, "a project's group has its face")
    expect(SessionGroup.all(fleet.sessions, by: .harness).allSatisfy { $0.face == nil }, "a group of an agent has no project's face")
    expect(groups.contains { $0.title == "storefront" && $0.sessions.count == 4 }, "sessions are grouped by project")
    let waits = fleet.sessions.first { $0.name == "checkout-tests" }
    expect(waits?.presence == .background && waits?.ongoing?.runs?.count == 3 && fleet.working.contains { $0.id == waits?.id },
           "a session that waits for its tests is among the working ones")
    if let tiles = fleet.sessions.first(where: { $0.name == "atlas-tiles" }), let peer = tiles.peer {
      let commands = try await Conversation(fleet: fleet, session: tiles, peer: peer).commands()
      expect(!commands.isEmpty, "a terminal session of Claude has its commands")
    }
    let runs = SessionGroup.inOrder(fleet.sessions, by: .project)
    expect(runs.first?.title == fleet.sessions.first?.group && runs.flatMap(\.sessions).count == fleet.sessions.count, "projects keep the order of a list and lose nobody")
    guard let session = fleet.sessions.first(where: { $0.name == "scratch" }), let peer = session.peer else {
      return expect(false, "the invented session is there")
    }
    let talk = Conversation(fleet: fleet, session: session, peer: peer)
    talk.open()
    await wait("its end is read first") { talk.loaded && !talk.entries.isEmpty }
    let first = talk.entries.count
    for _ in 0..<40 where talk.canLoadOlder {
      let count = talk.entries.count
      talk.loadOlder()
      await wait("an older page arrives") { !talk.loadingOlder && (talk.entries.count > count || !talk.canLoadOlder) }
    }
    expect(talk.entries.count > first * 2 && !talk.canLoadOlder, "every page up to the start can be read")
    expect(Set(talk.entries.map(\.id)).count == talk.entries.count, "no block is shown twice")
    let writers = talk.entries.compactMap { if case .user(let badge, _) = $0.kind { badge.writer } else { nil } }
    expect(writers.contains { $0.project != nil && $0.agent != nil }, "a letter has the face of its project and its agent")
    talk.close()

    guard let native = fleet.sessions.first(where: { $0.name == "checkout-flow" }), let other = native.peer else { return }
    let live = Conversation(fleet: fleet, session: native, peer: other)
    live.open()
    await wait("the runtime reports itself") { live.native?.plan != nil && live.loaded }
    live.draft = "Is it done? 7f3a"
    live.send()
    let sent = { live.entries.filter { $0.text.contains("7f3a") }.count }
    await wait("the message is shown") { sent() >= 1 }
    await wait("the answer is shown while it is written") {
      live.entries.contains { if case .assistant(let text, streaming: true) = $0.kind { !text.isEmpty } else { false } }
    }
    await wait("the turn ends") { live.turn?.status == .completed && !live.isWorking }
    try await Task.sleep(for: .milliseconds(1_500))
    expect(sent() == 1, "the message is shown once")
    let answers = live.entries.suffix(6).filter { if case .assistant(let text, _) = $0.kind { text.hasPrefix("Done. Expired") } else { false } }
    expect(answers.count == 1, "the answer is shown once: \(answers.count)")
    expect(live.draft.isEmpty && live.sendFailure == nil, "the composer is free again")
    live.close()
  }
}

extension NSView {
  var descendants: [NSView] { subviews.flatMap { [$0] + $0.descendants } }
}
