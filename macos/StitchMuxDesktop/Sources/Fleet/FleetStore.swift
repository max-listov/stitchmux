import Foundation
import Observation

/// What the app knows about the fleet. The daemon streams this Mac; the other machines, accounts
/// and limits are read again when something here changed and somebody is looking.
@MainActor @Observable
final class FleetStore {
  private(set) var sessions: [Session] = []
  private(set) var machines: [Machine] = []
  private(set) var accounts: [Account] = []
  private(set) var local = ""
  private(set) var version = ""
  let appUpdate = AppUpdate()
  /// Why the daemon is not heard, in words; nil while it is.
  private(set) var problem: String?
  /// Nothing listens on the socket, which is not a fault: StitchMux may simply not be running.
  private(set) var isUnreachable = false
  /// True once an answer arrived, so that "nothing yet" is not shown as "nothing".
  private(set) var loaded = false

  let control: Control
  @ObservationIgnored var onChange: () -> Void = {}
  @ObservationIgnored private var live: [String: ControlRow] = [:]
  @ObservationIgnored private var projects: [String: (key: String, face: ProjectFace?)] = [:]
  @ObservationIgnored private var tasks: [Task<Void, Never>] = []
  @ObservationIgnored private var refreshing: Task<Void, Never>?
  @ObservationIgnored private var refreshAgain = false
  @ObservationIgnored private var lastFleet = Date.distantPast
  /// Windows and panels that show the fleet at the moment.
  @ObservationIgnored private var viewers = 0

  init(control: Control = .standard) { self.control = control }

  func start() {
    guard tasks.isEmpty else { return }
    tasks = [Task { await follow() }, Task { await keepFresh() }]
  }

  /// A window or the panel came into view: what the stream does not carry may be old.
  func appear() {
    viewers += 1
    refresh()
  }
  func disappear() { viewers = max(0, viewers - 1) }

  func session(_ id: String?) -> Session? { sessions.first { $0.id == id } }
  func session(for peer: Peer) -> Session? { sessions.first { $0.id == peer.address } }
  var attention: [Session] { sessions.filter { $0.presence == .asks || $0.presence == .blocked } }
  /// In a turn, or waiting for what they started.
  var working: [Session] { sessions.filter(\.presence.isBusy) }
  /// Awake with nothing to do, the last to finish first.
  var idle: [Session] {
    sessions.filter { $0.presence == .idle }
      .sorted { ($0.quietSince ?? .distantPast, $1.id) > ($1.quietSince ?? .distantPast, $0.id) }
  }

  /// Asks for the whole fleet. Requests made while one is running become one more after it.
  func refresh() {
    guard refreshing == nil else {
      refreshAgain = true
      return
    }
    refreshing = Task {
      repeat {
        refreshAgain = false
        await load()
      } while refreshAgain
      refreshing = nil
    }
  }
  func refreshed() async {
    refresh()
    await refreshing?.value
  }

  private func load() async {
    do {
      async let answer = control.fleet()
      async let identities = control.identities()
      let fleet = try await answer
      // The project is a name beside the session; without it the directory is shown.
      if let known = try? await identities {
        projects = Dictionary(known.compactMap { row in
          row.project.map { (row.address, ($0, row.presentation.map { ProjectFace($0, address: row.address) })) }
        },
                              uniquingKeysWith: { first, _ in first })
      }
      lastFleet = .now
      if machines != fleet.machines { machines = fleet.machines }
      if accounts != fleet.accounts { accounts = fleet.accounts }
      if version != fleet.version { version = fleet.version }
      recover()
      join()
    } catch { lose(error) }
  }

  /// The local stream. A closed stream is opened again, slower each time it fails.
  private func follow() async {
    var delay = 1.0
    while !Task.isCancelled {
      do {
        for try await snapshot in control.watch() {
          delay = 1
          receive(snapshot)
        }
      } catch { lose(error) }
      try? await Task.sleep(for: .seconds(delay))
      delay = min(delay * 2, 15)
    }
  }

  private func receive(_ snapshot: ControlSnapshot) {
    let next = Dictionary(snapshot.sessions.map { ($0.identity.address, $0) }, uniquingKeysWith: { $1 })
    let first = !loaded
    if local != snapshot.machine { local = snapshot.machine }
    recover()
    // The daemon repeats its snapshot; only a difference is worth drawing.
    guard first || next != live else { return }
    let moved = first || Set(next.keys) != Set(live.keys)
      || next.contains { live[$0.key]?.state != $0.value.state || live[$0.key]?.availability != $0.value.availability }
    live = next
    join()
    if moved, viewers > 0 || first { refresh() }
  }

  /// The other machines have no stream. While somebody looks, they are asked again now and then.
  private func keepFresh() async {
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(5))
      let age = Date.now.timeIntervalSince(lastFleet)
      if viewers > 0 ? age > 15 : age > 300 { refresh() }
    }
  }

  private func join() {
    guard !machines.isEmpty else { return }
    let next = machines.flatMap { machine in
      machine.sessions.map { row in
        let id = "\(machine.machine):\(row.name)"
        return Session(machine: machine.machine, row: row, live: live[id], project: projects[id]?.key,
                       face: projects[id]?.face, isLocal: machine.machine == local)
      }
    }
    if next != sessions { sessions = next }
    loaded = true
    onChange()
  }

  private func recover() {
    if problem != nil { problem = nil }
    if isUnreachable { isUnreachable = false }
  }

  private func lose(_ error: Error) {
    guard !(error is CancellationError) else { return }
    let text = Trouble.text(error)
    let unreachable = if case StitchClientError.unreachable = error { true } else { false }
    if problem != text { problem = text }
    if isUnreachable != unreachable { isUnreachable = unreachable }
    onChange()
  }
}
