import AppKit
import Observation

/// Where the window is.
enum Place: Hashable, Sendable {
  case sessions, letters, search, accounts, usage, machines
  case session(String)

  static let pages: [Place] = [.sessions, .letters, .search, .accounts, .usage, .machines]
  var title: String {
    switch self {
    case .sessions: "All Sessions"
    case .letters: "Letters"
    case .search: "Search"
    case .accounts: "Accounts"
    case .usage: "Usage"
    case .machines: "Machines"
    case .session(let id): id
    }
  }
  var symbol: String {
    switch self {
    case .sessions: "rectangle.stack"
    case .letters: "envelope"
    case .search: "magnifyingglass"
    case .accounts: "person.crop.circle"
    case .usage: "chart.bar"
    case .machines: "desktopcomputer"
    case .session: "bubble.left.and.text.bubble.right"
    }
  }
}

/// How the list of sessions is arranged. It stays as the person left it.
@MainActor @Observable
final class Navigation {
  var place: Place { didSet { defaults.set(isOnBoard, forKey: "isOnBoard") } }
  private var isOnBoard: Bool { if case .session = place { true } else { false } }
  /// The conversations that are side by side. A page over them does not forget them.
  var board: Board { didSet { if board != oldValue { defaults.set(try? JSONEncoder().encode(board), forKey: "board") } } }
  /// The sessions chosen in the list. The conversation of a single one is shown beside it.
  var picked: Set<String> = [] { didSet { if picked != oldValue { pick(picked) } } }
  /// A conversation is open beside the list.
  var isPeeking = false
  var filter = ""
  var grouping: Grouping { didSet { defaults.set(grouping.rawValue, forKey: "grouping") } }
  var showsArchived: Bool { didSet { defaults.set(showsArchived, forKey: "showsArchived") } }
  var showsInspector: Bool { didSet { defaults.set(showsInspector, forKey: "showsInspector") } }
  /// The machine the list is narrowed to.
  var machine: String?
  var folded: Set<String> { didSet { defaults.set(folded.sorted(), forKey: "folded") } }

  @ObservationIgnored private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    let board = defaults.data(forKey: "board").flatMap { try? JSONDecoder().decode(Board.self, from: $0) } ?? Board()
    self.board = board
    place = defaults.bool(forKey: "isOnBoard") ? board.focus.map(Place.session) ?? .sessions : .sessions
    grouping = defaults.string(forKey: "grouping").flatMap(Grouping.init) ?? .project
    showsArchived = defaults.bool(forKey: "showsArchived")
    showsInspector = defaults.object(forKey: "showsInspector") as? Bool ?? true
    folded = Set(defaults.stringArray(forKey: "folded") ?? [])
  }

  /// Going somewhere is the window's work: it replaces the page, the inspector and the toolbar.
  @ObservationIgnored var go: (Place) -> Void = { _ in }
  @ObservationIgnored var pick: (Set<String>) -> Void = { _ in }
  @ObservationIgnored var openBeside: (_ id: String, _ edge: Board.Edge) -> Void = { _, _ in }
  var selection: Place? {
    get { place }
    set {
      guard let newValue else { return }
      // ⌥ and a click, the way a browser opens a link beside.
      if case .session(let id) = newValue, NSEvent.modifierFlags.contains(.option) { openBeside(id, .right) } else { go(newValue) }
    }
  }
  /// A search opens every fold: a match nobody can see is not an answer.
  subscript(isExpanded group: String) -> Bool {
    get { !filter.isBlank || !folded.contains(group) }
    set { if newValue { folded.remove(group) } else { folded.insert(group) } }
  }

  func visible(_ sessions: [Session]) -> [Session] {
    sessions.filter { session in
      (showsArchived || session.presence != .archived) && (machine == nil || session.machine == machine) && session.matches(filter)
    }
  }
}
