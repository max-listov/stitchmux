import Foundation

/// What can be done to a session, in one place: the menu, the table, the inspector and the menu
/// bar offer the same actions under the same names.
enum SessionAction: String, CaseIterable, Identifiable, Sendable {
  case wake, start, sleep, restart, stop
  case pin, unpin, chatOn, chatOff
  case rename, role, directory, environment, permissionMode, routerOn, routerOff
  case another, fork, compact, renew
  case terminal, shell, screen, finder, copyAddress
  case archive, remove

  var id: String { rawValue }
  static let groups: [[SessionAction]] = [
    [.wake, .start, .sleep, .restart, .stop],
    [.pin, .unpin, .chatOn, .chatOff],
    [.another, .fork, .compact, .renew],
    [.terminal, .shell, .screen, .finder, .copyAddress],
    [.archive, .remove],
  ]
  /// Settings the session is launched with. They stand apart: most apply at the next start.
  static let settings: [SessionAction] = [.rename, .role, .directory, .environment, .permissionMode, .routerOn, .routerOff]

  var title: String {
    switch self {
    case .wake: "Wake"
    case .start: "Start"
    case .sleep: "Put to Sleep"
    case .restart: "Restart"
    case .stop: "Stop"
    case .pin: "Pin"
    case .unpin: "Unpin"
    case .chatOn: "Allow Letters"
    case .chatOff: "Refuse Letters"
    case .rename: "Rename…"
    case .role: "Set Role…"
    case .directory: "Move to Another Folder…"
    case .environment: "Choose Environment File…"
    case .permissionMode: "Set Permission Mode…"
    case .routerOn: "Turn Router Mode On"
    case .routerOff: "Turn Router Mode Off"
    case .another: "New Session Like This"
    case .fork: "Fork…"
    case .compact: "Compact Context"
    case .renew: "Start a Fresh Conversation…"
    case .terminal: "Open in Terminal"
    case .shell: "Open a Shell Beside It"
    case .screen: "Show Terminal Screen"
    case .finder: "Show Folder in Finder"
    case .copyAddress: "Copy Address"
    case .archive: "Archive…"
    case .remove: "Remove…"
    }
  }
  var symbol: String {
    switch self {
    case .wake: "sun.max"
    case .start: "play"
    case .sleep: "moon"
    case .restart: "arrow.clockwise"
    case .stop: "stop"
    case .pin: "pin"
    case .unpin: "pin.slash"
    case .chatOn: "envelope"
    case .chatOff: "envelope.badge.shield.half.filled"
    case .rename: "pencil"
    case .role: "tag"
    case .directory: "folder"
    case .environment: "doc.badge.gearshape"
    case .permissionMode: "lock.shield"
    case .routerOn, .routerOff: "arrow.triangle.branch"
    case .another: "plus.square.on.square"
    case .fork: "arrow.branch"
    case .compact: "arrow.down.right.and.arrow.up.left"
    case .renew: "sparkles"
    case .terminal: "terminal"
    case .shell: "rectangle.split.2x1"
    case .screen: "text.viewfinder"
    case .finder: "folder"
    case .copyAddress: "doc.on.doc"
    case .archive: "archivebox"
    case .remove: "trash"
    }
  }

  /// Whether the action makes sense for the session as it is.
  func applies(to session: Session) -> Bool {
    let row = session.row
    let native = session.live.map { $0.runtime != .cli } ?? false
    let can = session.live?.driverCapabilities
    switch self {
    case .wake: return session.presence == .sleeping
    case .start: return [.stopped, .archived, .blocked].contains(session.presence) && !row.running
    case .sleep: return row.running && !row.sleeping && can?.sleep != false
    case .restart: return !row.archived
    case .stop: return row.running
    case .pin: return !row.pinned
    case .unpin: return row.pinned
    // The fleet does not say which of the two is set, so both are offered.
    case .chatOn, .chatOff: return true
    case .rename, .role, .directory, .copyAddress, .remove: return true
    case .archive: return native && !row.running && !row.archived
    case .environment, .permissionMode, .routerOn, .routerOff: return session.isLocal
    case .renew: return session.isLocal && !row.running
    case .another: return row.dir != nil && row.agent != nil && session.agent != "custom"
    case .fork: return can?.fork == true && row.running
    case .compact: return can?.compaction == true && row.running
    case .terminal: return true
    case .shell, .screen: return row.running && !native
    case .finder: return session.isLocal && row.dir != nil
    }
  }
  /// One session at a time: the action asks for a value or opens something.
  var isSingle: Bool {
    switch self {
    case .rename, .role, .directory, .environment, .permissionMode, .another, .fork, .renew, .terminal, .shell, .screen, .finder: true
    default: false
    }
  }
  var isDestructive: Bool { self == .remove }

  /// The question asked first, for what cannot be taken back or interrupts work.
  func question(_ sessions: [Session]) -> (title: String, detail: String, button: String)? {
    let who = sessions.count == 1 ? "“\(sessions[0].name)”" : Amount.count(sessions.count, "session")
    let working = sessions.filter(\.presence.isBusy).count
    let busy = working == 0 ? "" : working == sessions.count && working == 1 ? " It is working now." : " \(Amount.count(working, "session is", "sessions are")) working now."
    switch self {
    case .remove:
      return ("Remove \(who)?", "StitchMux stops it and forgets it. The conversation file stays on disk.\(busy)", "Remove")
    case .archive:
      return ("Archive \(who)?", "It leaves the lists and starts again only when you ask.", "Archive")
    case .renew:
      return ("Start a fresh conversation for \(who)?", "Folder and settings stay. StitchMux refuses while the present conversation still exists on disk.", "Start Fresh")
    case .stop where working > 0: return ("Stop \(who)?", "What it runs is interrupted.\(busy)", "Stop")
    case .restart where working > 0: return ("Restart \(who)?", "What it runs is interrupted.\(busy)", "Restart")
    case .restart where sessions.count > 1, .stop where sessions.count > 1: return ("\(title) \(who)?", "", title)
    default: return nil
    }
  }
}
