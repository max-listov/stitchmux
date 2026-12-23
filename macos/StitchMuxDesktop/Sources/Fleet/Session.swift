import Foundation

/// One session as the whole app sees it: the fleet's row, joined with what this Mac's daemon
/// streams about it and with the project its directory belongs to.
struct Session: Equatable, Identifiable, Sendable {
  let machine: String
  let row: SessionRow
  let live: ControlRow?
  let project: String?
  let face: ProjectFace?
  let isLocal: Bool

  /// The address. The name alone repeats between machines.
  let id: String
  let presence: Presence

  init(machine: String, row: SessionRow, live: ControlRow?, project: String?, face: ProjectFace? = nil,
       isLocal: Bool) {
    self.machine = machine
    self.row = row
    self.live = live
    self.project = project
    self.face = face
    self.isLocal = isLocal
    id = "\(machine):\(row.name)"
    presence = .of(row, live: live)
  }

  var name: String { row.name }
  var agent: String { row.agent?.rawValue ?? "unknown" }
  var profile: String { row.profile ?? "default" }
  /// How the profile is shown: its label, and its name where it has none.
  var profileTitle: String { row.profileLabel ?? profile }
  var group: String { project ?? row.dir.map(shortPath) ?? "No directory" }

  /// Nil until the session has a conversation of its own: without it no exact address exists.
  var peer: Peer? {
    if let live { return live.identity }
    guard let agent = row.agent, let thread = row.uuid else { return nil }
    return Peer(machine: machine, agent: agent, session: row.name, threadId: thread)
  }
  var registration: String? { live?.registrationGeneration }

  /// A session that runs in a terminal takes keys; the others take messages.
  var takesMessages: Bool { live.map { $0.runtime != .cli } ?? false }
  var question: String? { row.atPrompt ?? row.waitingFor }
  /// Why it does not work. A runtime that sleeps gives a reason too, and that is no fault.
  var trouble: String? { row.lifecycleError ?? ([.sleeping, .stopped, .archived].contains(presence) ? nil : live?.reason) }
  var modelName: String? { row.model ?? row.modelId }
  var contextPercent: Double? { row.context.percent }
  /// Said in a word where there is no number to say: nothing has been answered since the start or the last compaction.
  var contextWord: String? {
    switch row.context.fresh {
    case .empty: "Empty"
    case .compacted: "Compacted"
    default: nil
    }
  }
  static let contextHelp = ["Empty": "Nothing has been answered in this conversation yet", "Compacted": "The next answer measures what is left"]
  /// How full its context is, in tokens: `137k/1M`.
  var contextFill: String? {
    guard let used = row.context.usedTokens, let limit = row.context.limitTokens else { return nil }
    return "\(Amount.short(Double(used)))/\(Amount.short(Double(limit)))"
  }
  /// How the agent is run, in the words of `runtime.list`.
  var mode: String? { live.map { $0.runtime == .cli ? "tui" : $0.runtime.rawValue } }
  /// When it last said or heard something.
  var quietSince: Date? { Time.date(row.lastMessage?.createdAt) }
  /// What runs for it outside its turn. The stream knows sooner than the fleet's row.
  var ongoing: API.OngoingWork? { live?.ongoing ?? row.ongoing }
  /// What runs in the background, when that is what it is busy with.
  var brief: OngoingBrief? { presence == .background ? ongoing?.brief : nil }
  var stateText: String { question ?? brief?.text ?? presence.title }
  var turnStarted: Date? { Time.date(live?.turn?.startedAt ?? row.turnStartedAt) }

  /// The words a search is matched against. `@name` is a profile, so `@2` cannot mean a version.
  var haystack: String {
    let words: [String?] = [
      name, machine, project, row.dir, agent, "@\(profile)", "\(agent)-\(profile)", "@\(profileTitle)",
      row.account?.label, row.model, row.modelId, row.role, presence.title, brief?.name,
    ]
    return words.compactMap(\.self).joined(separator: "\n").lowercased()
  }
  func matches(_ query: String) -> Bool {
    let words = query.lowercased().split(whereSeparator: \.isWhitespace)
    guard !words.isEmpty else { return true }
    let text = haystack
    return words.allSatisfy { text.contains($0) }
  }
}

enum Grouping: String, CaseIterable, Sendable {
  case project, profile, harness, state, machine, none
  var title: String {
    switch self {
    case .harness: "Agent"
    case .none: "No Groups"
    default: rawValue.capitalized
    }
  }
}

struct SessionGroup: Equatable, Identifiable, Sendable {
  let id: String
  let title: String
  /// The runtime the group stands for, when it stands for one.
  let agent: String?
  let sessions: [Session]
  /// Set when every session in it is one project's or one folder's.
  let isPlace: Bool
  /// Whether one more session can be started where these work.
  var isExtensible: Bool { isPlace && sessions.contains { SessionAction.another.applies(to: $0) } }
  var project: String? { isPlace ? sessions.first?.project : nil }
  var face: ProjectFace? { isPlace ? sessions.lazy.compactMap(\.face).first : nil }

  /// Groups go by name and the awake come before the sleeping. The order never follows the last
  /// activity: a place that keeps changing cannot be remembered.
  static func all(_ sessions: [Session], by grouping: Grouping) -> [SessionGroup] {
    Dictionary(grouping: sessions) { heading($0, grouping).title }.values.map { (heading($0[0], grouping), $0) }
      .sorted { $0.0.order != $1.0.order ? $0.0.order < $1.0.order : precedes($0.0.title, $1.0.title) }
      .map { SessionGroup(grouping, $0.agent, $0.title, $1.sorted(by: place)) }
  }

  /// Groups in the order their sessions come: for a list that has an order of its own.
  static func inOrder(_ sessions: [Session], by grouping: Grouping) -> [SessionGroup] {
    var order: [String] = []
    let known = Dictionary(grouping: sessions) { heading($0, grouping).title }
    for session in sessions {
      let title = heading(session, grouping).title
      if !order.contains(title) { order.append(title) }
    }
    return order.compactMap { title in
      known[title].map { SessionGroup(grouping, heading($0[0], grouping).agent, title, $0) }
    }
  }

  private init(_ grouping: Grouping, _ agent: String?, _ title: String, _ sessions: [Session]) {
    id = "\(grouping.rawValue):\(title)"
    self.title = title
    self.agent = agent
    self.sessions = sessions
    isPlace = grouping == .project
  }
  private static func heading(_ session: Session, _ grouping: Grouping) -> (title: String, order: Int, agent: String?) {
    switch grouping {
    case .project: (session.group, session.project == nil ? 1 : 0, nil)
    case .profile: ("\(session.agent) · \(session.profileTitle)", 0, session.agent)
    case .harness: (session.agent, 0, session.agent)
    case .state: (session.presence.title, Presence.allCases.firstIndex(of: session.presence) ?? 0, nil)
    case .machine: (session.machine, session.isLocal ? 0 : 1, nil)
    case .none: ("Sessions", 0, nil)
    }
  }

  static func place(_ a: Session, _ b: Session) -> Bool {
    if a.presence.rank != b.presence.rank { return a.presence.rank < b.presence.rank }
    return a.name == b.name ? a.id < b.id : precedes(a.name, b.name)
  }
  private static func precedes(_ a: String, _ b: String) -> Bool {
    a.compare(b, options: [.numeric, .caseInsensitive]) == .orderedAscending
  }
}
