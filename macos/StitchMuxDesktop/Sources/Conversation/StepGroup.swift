import Foundation

/// What a run of steps did, in words: "Created 4 files, edited 7 files, ran 3 commands".
struct StepGroup: Equatable, Sendable {
  let steps: [Entry]
  var isOpen = false
  /// Set while the turn is still at these steps: the line then says what runs now.
  var activity: Activity?

  /// The order in which kinds of work are told. Edits are told by their files.
  private static let order: [API.StepKind] = [.command, .read, .search, .web, .agent, .plan, .question, .server, .other]

  /// The files the steps changed, each once.
  var files: [ChangedFile] { steps.reduce(into: FileChanges()) { $0.add($1) }.files }
  var pictures: [API.MessagePicture] {
    steps.flatMap { step -> [API.MessagePicture] in
      switch step.kind {
      case .tool(let tool): tool.pictures
      case .picture(let picture, _): [picture]
      default: []
      }
    }
    .filter { $0.unavailable == nil }
  }

  var summary: String {
    let files = files
    var parts: [String] = []
    func changed(_ verb: String, _ change: API.ChangedFileChange) {
      let those = files.filter { $0.change == change }
      if let one = those.first { parts.append("\(verb) \(those.count == 1 ? one.name : Amount.count(those.count, "file"))") }
    }
    changed("created", .created)
    changed("edited", .edited)
    changed("deleted", .deleted)
    let tools = steps.compactMap { if case .tool(let tool) = $0.kind { tool } else { nil } }
    let readers = Set(tools.flatMap(\.letters).map(\.reader))
    if let one = readers.first { parts.append("wrote to \(readers.count == 1 ? one : Amount.count(readers.count, "agent"))") }
    for kind in Self.order {
      let those = tools.filter { $0.step.kind == kind && $0.letters.isEmpty }
      if !those.isEmpty { parts.append(Self.words(kind, those)) }
    }
    // An edit without a file changed nothing that is known: it failed, or it is not over.
    let edits = tools.filter { $0.step.kind == .edit && $0.changes.isEmpty }
    if edits.contains(where: { $0.state == .running }) { parts.append("editing a file") }
    else if edits.contains(where: { $0.state == .done }) { parts.append("edited a file") }
    else if !edits.isEmpty { parts.append(edits.count == 1 ? "tried to edit a file" : "tried to edit a file \(edits.count) times") }
    if parts.isEmpty { parts.append(pictures.isEmpty ? "thought" : Amount.count(pictures.count, "picture")) }
    let line = parts.joined(separator: ", ")
    return line.prefix(1).uppercased() + line.dropFirst()
  }

  private static func words(_ kind: API.StepKind, _ tools: [Entry.Tool]) -> String {
    let count = tools.count
    func times(_ said: String) -> String { count == 1 ? said : "\(said) \(count) times" }
    switch kind {
    case .command: return count == 1 ? "ran a command" : "ran \(count) commands"
    case .read:
      let paths = Set(tools.compactMap { $0.step.subject ?? $0.request?.firstLine() })
      if paths.count > 1 { return "read \(paths.count) files" }
      guard let path = paths.first, path.hasPrefix("/") || !path.contains(" ") else { return "read a file" }
      return "read \(path.fileName)"
    case .search: return times("searched the files")
    case .web: return times("looked on the web")
    case .agent: return count == 1 ? "ran an agent" : "ran \(count) agents"
    case .plan: return "updated the plan"
    case .question: return count == 1 ? "asked a question" : "asked \(count) questions"
    case .server:
      let servers = Set(tools.map { $0.step.subject ?? $0.name })
      return "used \(servers.count == 1 ? servers.first ?? "a server" : Amount.count(servers.count, "server"))"
    default:
      let names = Set(tools.map(\.name))
      if names == ["Skill"] { return times("took a skill") }
      return names.count == 1 ? "used \(names.first ?? "a tool")" : "used \(names.count) tools"
    }
  }

  /// What a step that has not ended is doing.
  static func doing(_ step: Entry) -> String? {
    guard case .tool(let tool) = step.kind, tool.state == .running else { return nil }
    switch tool.step.kind {
    case .edit: return "Editing \(tool.step.subject?.fileName ?? "a file")"
    case .command: return "Running a command"
    case .read: return "Reading a file"
    case .search: return "Searching the files"
    case .web: return "Looking on the web"
    case .agent: return "Running an agent"
    case .plan: return "Updating the plan"
    case .question: return "Asking a question"
    default: return "Using \(tool.step.subject ?? tool.name)"
    }
  }
}

struct Activity: Equatable, Sendable {
  var words: String
  /// When the turn began.
  var since: Date?
}

struct TurnChanges: Equatable, Sendable { let files: [ChangedFile]; var isOpen = false }

/// Collects the files of several steps; one changed twice is one file with both counts.
struct FileChanges {
  private(set) var files: [ChangedFile] = []
  private var places: [String: Int] = [:]

  mutating func add(_ step: Entry) {
    guard case .tool(let tool) = step.kind else { return }
    for file in tool.changes { add(file) }
  }
  private mutating func add(_ file: ChangedFile) {
    guard let place = places[file.path] else {
      places[file.path] = files.count
      return files.append(file)
    }
    func sum(_ a: Int64?, _ b: Int64?) -> Int64? { a == nil ? b : a! + (b ?? 0) }
    let known = files[place]
    files[place] = ChangedFile(path: file.path, change: known.change == .created && file.change == .edited ? .created : file.change,
                               added: sum(known.added, file.added), removed: sum(known.removed, file.removed))
  }
}

extension API.MessageLetter {
  /// Whom it is for, as a reader knows them.
  var reader: String { peer?.address ?? to }
}
extension String {
  var fileName: String { split(separator: "/").last.map(String.init) ?? self }
}
extension ChangedFile {
  var name: String { path.fileName }
}
extension [ChangedFile] {
  /// Nil when no file has a count: that is not "nothing changed".
  var added: Int64? { contains { $0.added != nil } ? reduce(0) { $0 + ($1.added ?? 0) } : nil }
  var removed: Int64? { contains { $0.removed != nil } ? reduce(0) { $0 + ($1.removed ?? 0) } : nil }
}

/// How much of an agent's work the conversation shows.
enum Detail: String, CaseIterable, Sendable {
  case grouped, every, none
  var title: String {
    switch self {
    case .grouped: "Steps in Groups"
    case .every: "Every Step"
    case .none: "Only Messages"
    }
  }
}

/// Turns the entries of a conversation into the rows that are shown.
struct Arrangement {
  /// The groups and lists the reader opened.
  private(set) var open: Set<String> = []
  /// Which group a step was in. A group grows at both ends and keeps its name, so what is open stays open.
  private var owners: [String: String] = [:]

  mutating func toggle(_ id: String) { if open.remove(id) == nil { open.insert(id) } }
  /// Opens the group a step is hidden in.
  mutating func reveal(_ step: String) { if let group = owners[step] { open.insert(group) } }

  mutating func rows(_ entries: [Entry], detail: Detail, isWorking: Bool, since: Date?) -> [Entry] {
    let now = isWorking ? Activity(words: Self.words(entries), since: since) : nil
    if detail == .every { return entries + (now.map { [Self.line($0)] } ?? []) }
    var result: [Entry] = []
    result.reserveCapacity(entries.count)
    var owners: [String: String] = [:]
    var taken: Set<String> = []
    var run: [Entry] = []
    var changes = FileChanges()
    var firstChange: String?
    var isCut = false

    func finishTurn() {
      if changes.files.count > 1, let firstChange {
        let id = "changes:\(firstChange)"
        // The day the next message begins is not the day of this turn.
        let place = result.lastIndex { if case .day = $0.kind { false } else { true } }.map { $0 + 1 } ?? 0
        result.insert(Entry(id: id, date: nil, kind: .changes(.init(files: changes.files, isOpen: open.contains(id)))), at: place)
      }
      (changes, firstChange) = (FileChanges(), nil)
    }
    func finishRun(isLast: Bool = false) -> Bool {
      defer { run = [] }
      guard let first = run.first else { return false }
      for step in run {
        let before = changes.files.count
        changes.add(step)
        if firstChange == nil, changes.files.count > before { firstChange = step.id }
      }
      if detail == .none { return false }
      // Notes of a harness are not work; alone they stay what they are.
      guard run.contains(where: \.isWork) else {
        result += run
        return false
      }
      let before = self.owners
      let known = run.lazy.compactMap { before[$0.id] }.first { !taken.contains($0) }
      let id = known ?? "steps:\(first.id)"
      taken.insert(id)
      for step in run { owners[step.id] = id }
      let isOpen = open.contains(id)
      let leads = isLast && !isOpen
      result.append(Entry(id: id, date: first.date, kind: .steps(.init(steps: run, isOpen: isOpen, activity: leads ? now : nil)), seq: first.seq))
      if isOpen {
        result += run.map { step in
          var step = step
          step.isNested = true
          return step
        }
      }
      return leads && now != nil
    }

    for entry in entries {
      if entry.isStep {
        run.append(entry)
        continue
      }
      // Something said to an agent in the middle of its work does not end the turn; its last word does.
      let isBetween = !run.contains(where: \.isWork) && !isCut
      _ = finishRun()
      // Nor does midnight.
      if case .day = entry.kind { isCut = !isBetween } else { isCut = false }
      if case .user = entry.kind, isBetween { finishTurn() }
      result.append(entry)
    }
    let isSaid = finishRun(isLast: true)
    if let now { if !isSaid { result.append(Self.line(now)) } } else { finishTurn() }
    self.owners = owners
    return result
  }

  private static func line(_ activity: Activity) -> Entry { Entry(id: "activity", date: nil, kind: .activity(activity)) }
  /// The step that runs, looked for in what came after the last message.
  private static func words(_ entries: [Entry]) -> String {
    for entry in entries.reversed() {
      if let words = StepGroup.doing(entry) { return words }
      switch entry.kind {
      case .user, .assistant(_, streaming: false): return "Working"
      case .assistant: return "Writing"
      case .reasoning(_, streaming: true): return "Thinking"
      default: continue
      }
    }
    return "Working"
  }
}

extension Entry {
  fileprivate var isWork: Bool { if case .notice = kind { false } else { isStep } }
  /// A line of the conversation's own making.
  var isMark: Bool { switch kind { case .mark, .day: true; default: false } }
  var isStep: Bool {
    switch kind {
    case .tool, .reasoning, .notice(_, isError: false), .picture(_, mine: false): true
    default: false
    }
  }
}
