import Foundation
import Observation

/// One open conversation: its history, what is being said now, and what waits for an answer.
/// It works only while it is on screen.
@MainActor @Observable
final class Conversation: Feed {
  /// What a native runtime reports about itself beside its words.
  struct Native: Equatable {
    var generation: String
    var registration: String?
    var state: API.NativeSnapshotState?
    var turn: Turn?
    var pending: [PendingRequest] = []
    var permissionMode: API.Mode?
    var context: API.NativeSnapshotContextUsage?
    var plan: API.NativeSnapshotPlan?
    var subagents: [API.NativeSubagent] = []
    var tasks: [API.NativeSnapshotBackgroundTask] = []
    var waits: [API.NativeSnapshotScheduledWait] = []
    var hold: Hold?
    var selection: Selection?
  }
  /// A message this app sent that the conversation does not show yet.
  private struct Outgoing { let id: String; let text: String; let date: Date; let images: Int }

  let id: String
  let peer: Peer
  /// The subagent whose own conversation this is.
  let subagent: API.MessageSubagent?
  private(set) var entries: [Entry] = []
  private(set) var native: Native?
  /// The state of a session on another machine, which no stream brings here.
  private(set) var remote: ControlRow?
  private(set) var menu: TerminalPrompt?
  private(set) var failure: String?
  private(set) var loaded = false
  private(set) var loadingOlder = false
  private(set) var sending = false
  var sendFailure: String?
  var draft = ""
  var images: [Picture] = []

  struct Picture: Identifiable, Equatable { let id = UUID(); let data: Data; let mediaType: API.MediaType }

  let fleet: FleetStore
  @ObservationIgnored private var history: History?
  /// What has come of a reading that is not whole yet.
  @ObservationIgnored private var coming: History?
  @ObservationIgnored private var live = LiveContent()
  @ObservationIgnored private var outgoing: [Outgoing] = []
  @ObservationIgnored private var built: [String: (message: Message, entries: [Entry])] = [:]
  @ObservationIgnored private var tasks: [Task<Void, Never>] = []
  @ObservationIgnored private var pendingRebuild: Task<Void, Never>?
  @ObservationIgnored private var nap: Task<Void, Never>?
  @ObservationIgnored private var cursor: API.NativeCursor?
  /// Those who wrote here, as the messages show them.
  @ObservationIgnored private var writers: [String: Entry.Writer] = [:]
  @ObservationIgnored private var olderFailure: String?
  @ObservationIgnored private var pace: (Presence, Turn?)?

  private var control: Control { fleet.control }
  var session: Session? { fleet.session(id) }

  /// A picture of the transcript: the daemon's contract names it, the command reads it.
  nonisolated func read(_ picture: API.MessagePicture) async throws -> Data {
    let answer = try await Command.run(["transcript", id, "--image", picture.address])
    guard let start = answer.range(of: ";base64,"), let data = Data(base64Encoded: String(answer[start.upperBound...]), options: .ignoreUnknownCharacters)
    else { throw Command.Failure(text: answer) }
    return data
  }
  var row: ControlRow? { session?.live ?? remote }
  var registration: String? { native?.registration ?? row?.registrationGeneration }
  var capabilities: Capabilities? { row?.driverCapabilities }
  var takesMessages: Bool { row.map { $0.runtime != .cli } ?? false }
  var streams: Bool { capabilities?.nativeStream == true || row?.runtime == .native }
  var turn: Turn? { native?.turn ?? row?.turn }
  var isWorking: Bool {
    if let state = native?.state { return state == .working || state == .compacting }
    return session?.presence == .working
  }
  /// When the turn that runs now began, if its runtime says so.
  var turnStarted: Date? { (turn?.status == .inProgress ? Time.date(turn?.startedAt) : nil) ?? session?.turnStarted }
  /// What runs outside the turn. This session's own row is read more often than the fleet's.
  var ongoing: API.OngoingWork? { row?.ongoing ?? session?.ongoing }
  /// A session in a terminal tells of no turn: that it works is what its screen shows.
  private var stopsInTerminal: Bool { capabilities?.terminalInterrupt == true && session?.presence == .working }
  var canInterrupt: Bool { stopsInTerminal || capabilities?.interrupt == true && turn?.status == .inProgress }
  /// A terminal takes no pictures. An agent on this Mac reads one from a file it is told of.
  var acceptsImages: Bool {
    session?.isLocal == true && (capabilities?.imageInput == true || row?.runtime == .cli)
  }

  init(fleet: FleetStore, session: Session, peer: Peer, subagent: API.MessageSubagent? = nil) {
    self.fleet = fleet
    self.id = session.id
    self.peer = peer
    self.subagent = subagent
  }

  // MARK: Following

  func open() {
    guard tasks.isEmpty else { return }
    tasks = [Task { await follow() }]
    if subagent == nil { tasks += [Task { await listen() }, Task { await tend() }] }
  }
  func close() {
    tasks.forEach { $0.cancel() }
    tasks = []
    nap?.cancel()
  }

  /// The fleet changed. A session that started or ended a turn has something new to read.
  func fleetChanged() {
    let next = session.map { ($0.presence, $0.live?.turn) }
    if next?.0 != pace?.0 || next?.1 != pace?.1 { nap?.cancel() }
    pace = next
    // Who wrote may only now be known, or have got a face.
    if writers != known(writers.keys) { rebuildSoon() }
  }
  func refresh() { nap?.cancel() }

  /// The stored conversation, as the daemon says it is written.
  private func follow() async {
    var delay = 0.5
    while !Task.isCancelled {
      do {
        for try await event in control.watchTranscript(peer, agent: subagent?.id) {
          delay = 0.5
          take(event)
        }
      } catch is CancellationError { return } catch { report(Trouble.text(error)) }
      try? await Task.sleep(for: .seconds(delay))
      delay = min(delay * 2, 10)
    }
  }

  private func take(_ event: API.TranscriptEvent) {
    switch event {
    case .opened(let opened):
      coming = History(opened)
      if opened.more { return }
    case .changed(let change):
      if coming == nil { coming = history }
      coming?.take(change)
      if change.more { return }
    // A new session has no history until its first message.
    case .unavailable(let answer):
      (history, coming) = (nil, nil)
      return report(answer.reason)
    case .unrecognized: return
    }
    if let history { coming?.keep(history) }
    (history, coming) = (coming, nil)
    if failure != nil { failure = nil }
    // The first reading is shown at once: loaded without it would say that there is nothing.
    if loaded { rebuildSoon() } else {
      rebuild()
      loaded = true
    }
    if let target { read(to: target) }
  }
  private func report(_ reason: String) {
    if failure != reason { failure = reason }
    if !loaded { loaded = true }
    rebuildSoon()
  }

  /// What no stream brings: the state of a session of another machine, and the menu a terminal shows.
  private func tend() async {
    while !Task.isCancelled {
      let session = session
      if session?.isLocal == false { remote = (try? await control.session(peer)) ?? remote }
      await readMenu(session)
      let rest = Task { _ = try? await Task.sleep(for: pause(session)) }
      nap = rest
      await withTaskCancellationHandler { await rest.value } onCancel: { rest.cancel() }
    }
  }

  private func pause(_ session: Session?) -> Duration {
    let near = session?.isLocal != false
    switch session?.presence {
    case .working: return .milliseconds(near ? 1000 : 3000)
    case .asks, .background: return .milliseconds(near ? 1500 : 4000)
    case .idle: return .seconds(near ? 5 : 10)
    default: return .seconds(30)
    }
  }

  /// A terminal session stops at menus; only its screen knows what they offer.
  private func readMenu(_ session: Session?) async {
    guard session?.presence == .asks, !takesMessages else {
      if menu != nil { menu = nil }
      return
    }
    let next = try? await control.terminalPrompt(peer)
    let shown = next?.menu == nil ? nil : next
    if shown != menu { menu = shown }
  }

  private func listen() async {
    var delay = 1.0
    while !Task.isCancelled {
      if streams, session?.row.running != false {
        do {
          if session?.isLocal == false {
            let snapshot = try await control.readNative(peer, after: cursor)
            receive(snapshot)
            delay = isWorking ? 1.5 : 5
          } else {
            for try await snapshot in control.watchNative(peer) {
              receive(snapshot)
              delay = 1
            }
          }
        } catch is CancellationError { return } catch { delay = min(delay * 2, 20) }
      } else { delay = 3 }
      try? await Task.sleep(for: .seconds(delay))
    }
  }

  private func receive(_ snapshot: NativeSnapshot) {
    guard snapshot.status == .live else { return }
    cursor = .init(generation: snapshot.generation, sequence: snapshot.sequence)
    live.apply(snapshot)
    var next = native ?? Native(generation: snapshot.generation)
    let turnBefore = next.turn
    next.generation = snapshot.generation
    next.registration = snapshot.registrationGeneration ?? next.registration
    next.state = snapshot.state ?? next.state
    next.turn = snapshot.turn ?? next.turn
    next.pending = snapshot.pending
    next.permissionMode = snapshot.permissionMode ?? next.permissionMode
    next.context = snapshot.contextUsage ?? next.context
    next.plan = snapshot.plan ?? next.plan
    next.subagents = snapshot.subagents ?? next.subagents
    next.tasks = snapshot.backgroundTasks ?? next.tasks
    next.waits = snapshot.scheduledWaits ?? next.waits
    next.hold = snapshot.deliveryHold
    next.selection = snapshot.selection ?? next.selection
    if next != native { native = next }
    if !snapshot.records.isEmpty || !snapshot.baseline.isEmpty || snapshot.reset != nil { rebuildSoon() }
    if next.turn != turnBefore || snapshot.reset == .context { nap?.cancel() }
  }

  var canLoadOlder: Bool { history?.reachedStart == false }
  /// The reader came near the top of what is loaded.
  func loadOlder() { read(to: nil) }

  /// A line the reader asked to see, loaded however far up it is.
  private(set) var target: Int?
  func reveal(_ line: Int) {
    target = line
    read(to: line)
  }
  func revealed() { target = nil }
  var opensFiles: Bool { session?.isLocal == true }
  var rewinds: Bool { capabilities?.rollback == true }

  private static let page = 200
  /// Messages a step up brings at least: some pages hold nothing but a harness's bookkeeping.
  private static let step = 40

  /// Reads upwards: one step, or as far as a line. The line asked for last is read after what is read now.
  private func read(to line: Int?) {
    let isRead = line.map { (history?.from ?? 1) <= max(1, $0 - 20) } ?? false
    guard !loadingOlder, !isRead, let history, !history.reachedStart else { return }
    loadingOlder = true
    let wanted = history.older.count + Self.step
    Task {
      do {
        while let known = self.history, !known.reachedStart, line.map({ known.from > max(1, $0 - 20) }) ?? (known.older.count < wanted) {
          let page = try await control.transcript(peer, .before(known.from, limit: Self.page), agent: subagent?.id)
          guard page.source.available else { throw Command.Failure(text: page.source.error ?? "No history") }
          // Another conversation came in its place while the page was on the way.
          guard self.history?.conversation == known.conversation, self.history?.from == known.from else { break }
          // A page that does not begin higher up would be asked for forever.
          guard Int(page.window.firstLine) < known.from else { throw Command.Failure(text: "The transcript did not go further back.") }
          self.history?.prepend(page)
        }
        olderFailure = nil
      } catch { olderFailure = Trouble.text(error) }
      loadingOlder = false
      rebuild()
      if olderFailure == nil, let target, target != line { read(to: target) }
    }
  }

  // MARK: Entries

  private func rebuild() {
    let messages = history?.messages ?? []
    var stored: [Entry] = []
    stored.reserveCapacity(messages.count)
    var kept: [String: (Message, [Entry])] = [:]
    kept.reserveCapacity(messages.count)
    for message in messages {
      let known = built[message.id].flatMap { $0.message == message ? $0 : nil }
      let entries = known?.entries ?? Framing.entries(message)
      kept[message.id] = (message, entries)
      stored += entries
    }
    built = kept
    settleOutgoing(messages)
    stored += live.entries(besides: messages)
    stored += outgoing.map { sent in
      Entry(id: "sent:\(sent.id)", date: sent.date, kind: .user(
        .init(kind: .you, label: "You", detail: "sent"),
        sent.images == 0 ? sent.text : "\(sent.text)\n[\(Amount.count(sent.images, "image"))]"))
    }
    let next = marked(signed(stored))
    if next != entries { entries = next }
  }

  private func signed(_ entries: [Entry]) -> [Entry] {
    writers = known(Set(entries.compactMap(\.writerAddress)))
    return entries.signed(by: writers)
  }
  private func known(_ addresses: some Sequence<String>) -> [String: Entry.Writer] {
    .init(addresses, fleet: fleet, besides: session?.machine)
  }

  /// Words arrive faster than they can be read. One drawing covers all that came in a moment.
  private func rebuildSoon() {
    guard pendingRebuild == nil else { return }
    pendingRebuild = Task {
      try? await Task.sleep(for: .milliseconds(80))
      pendingRebuild = nil
      rebuild()
    }
  }

  private func settleOutgoing(_ messages: [Message]) {
    guard !outgoing.isEmpty else { return }
    let recent = messages.suffix(200).filter { $0.role == .user }
    outgoing.removeAll { sent in
      recent.contains { message in
        message.envelope?.messageId == sent.id
          || (message.text?.trimmed == sent.text.trimmed && (Time.date(message.createdAt) ?? .distantPast) > sent.date - 5)
      }
    }
  }

  private func marked(_ entries: [Entry]) -> [Entry] {
    guard let history else { return entries }
    let top: String
    if let olderFailure { top = "Earlier messages could not be read: \(olderFailure)" }
    else if !history.reachedStart { top = "Earlier messages · \(Int(history.share * 100))% loaded" }
    else if history.earlierFiles > 0 {
      top = "This file begins here · \(Amount.count(history.earlierFiles, "earlier file")) not shown"
    } else { top = "Beginning of the conversation" }
    return entries.marked(top: top)
  }

  // MARK: Writing

  var canSend: Bool { !sending && (!draft.isBlank || !images.isEmpty) }

  /// `now` breaks into the running turn instead of waiting for its end.
  func send(now: Bool = false) {
    guard canSend else { return }
    let (text, pictures) = (draft, images)
    (draft, images) = ("", [])
    sending = true
    sendFailure = nil
    Task {
      do {
        try await deliver(text, pictures, now: now)
      } catch {
        sendFailure = Trouble.text(error)
        if draft.isEmpty { draft = text }
        if images.isEmpty { images = pictures }
      }
      sending = false
      rebuild()
      nap?.cancel()
    }
  }

  private func deliver(_ text: String, _ pictures: [Picture], now: Bool) async throws {
    var references: [AttachmentReference] = []
    if !pictures.isEmpty, !takesMessages {
      let files = try pictures.map { try $0.saved().path(percentEncoded: false) }
      return try await deliver(([text.trimmed] + files.map { "Image: \($0)" }).filter { !$0.isEmpty }.joined(separator: "\n"), [], now: now)
    }
    for picture in pictures {
      references.append(try await control.attach(peer, image: picture.data, mediaType: picture.mediaType))
    }
    let command = text.trimmed
    if takesMessages, command.hasPrefix("/"), pictures.isEmpty, capabilities?.commandCatalog == true {
      let parts = command.dropFirst().split(separator: " ", maxSplits: 1).map(String.init)
      if let name = parts.first, try await commands().contains(where: { $0.name == name }) {
        return try await control.run(peer, command: name, arguments: parts.count > 1 ? parts[1] : "")
      }
    }
    if now, capabilities?.turnSteering == true, let turn, turn.status == .inProgress, let native, let registration {
      return try await control.steer(peer, registration: registration, generation: native.generation,
                                     turn: turn.id, text: text, images: references)
    }
    // An awake terminal session gets the keys a person would press. Everything else gets a message,
    // which also wakes a sleeping session.
    if !takesMessages, session?.row.running == true, references.isEmpty {
      let date = Date.now
      try await control.type(peer, text: text)
      outgoing.append(Outgoing(id: Control.operation(), text: text, date: date, images: 0))
      return
    }
    let receipt = try await control.send(peer, registration: registration, text: text, images: references, now: now)
    outgoing.append(Outgoing(id: receipt.messageId, text: text, date: .now, images: references.count))
    if let hold = receipt.deliveryHold { sendFailure = "Not delivered yet: \(hold.reason)" }
  }

  @ObservationIgnored private var catalog: [AgentCommand]?
  /// A terminal session of Claude has them too: there they are typed.
  var hasCommands: Bool { capabilities?.commandCatalog == true || (row?.runtime == .cli && session?.agent == "claude") }
  func commands() async throws -> [AgentCommand] {
    if let catalog { return catalog }
    guard hasCommands else { return [] }
    let commands = try await control.commands(peer)
    catalog = commands
    return commands
  }

  func interrupt() async throws {
    if stopsInTerminal { return try await control.interruptTerminal(peer) }
    guard let turn else { return }
    let generation = if let native { native.generation } else { try await control.readNative(peer, after: nil).generation }
    try await control.interrupt(peer, generation: generation, turn: turn.id)
  }

  // MARK: Answering

  func choose(_ option: API.TerminalOption) async throws {
    guard let observation = menu?.observationId else { return }
    try await control.answerTerminal(peer, observation: observation, option: option.id)
    menu = nil
    nap?.cancel()
  }
  func answer(_ request: PendingRequest, decision: API.Decision?, answers: [String: [String]]? = nil) async throws {
    guard let native else { return }
    let outcome = try await control.respond(peer, generation: native.generation, request: request,
                                            decision: decision, answers: answers)
    if outcome == .uncertain {
      throw Command.Failure(text: "The answer was sent; the agent has not confirmed it.")
    }
  }
}
