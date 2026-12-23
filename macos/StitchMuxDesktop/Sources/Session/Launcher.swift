import Foundation
import Observation

/// What a new session needs: where it runs, what runs in it, and as whom.
struct Launch: Equatable, Sendable {
  var machine: String
  var folder: String
  var agent: String
  /// How the agent is run, as `runtime.list` names it; nil leaves it to the daemon.
  var mode: String?
  var profile = "default"
  var name = ""
}

/// An agent under one of its profiles, with what is left of its plan.
struct Who: Equatable, Identifiable, Sendable {
  let agent: String
  let mode: String?
  let profile: String
  /// How the profile is shown; nil when its machine has nothing better than its name.
  let label: String?
  let account: String?
  /// The plan of its account; nil when the account is not known here.
  let limits: API.AccountLimits?
  /// Its login ended on that machine: a session under it cannot work until somebody signs in.
  var isSignedOut = false
  /// The windows that run now, as the provider orders them.
  var windows: [API.AccountWindow] { (limits?.windows ?? []).filter { !$0.isOver() } }
  /// How full the plan is; nil when nobody has read it.
  var used: Double? { windows.tightest?.percent }
  var id: String { "\(agent)/\(profile)" }
  /// The mark beside it tells the agent already, so a label or a real name stands alone.
  var title: String {
    if let label { return label }
    let program = agent == "claude" ? "Claude" : AgentIcon.title(agent)
    return profile == "default" ? program : profile.allSatisfy(\.isNumber) ? "\(program) \(profile)" : profile
  }
}

/// A folder sessions already work in.
struct Workplace: Equatable, Identifiable, Sendable {
  let machine: String
  let path: String
  let title: String
  let isLocal: Bool
  var project: String?
  var face: ProjectFace?
  var id: String { "\(machine):\(path)" }

  /// Where something runs now comes first, then where something was said last.
  static func all(_ sessions: [Session]) -> [Workplace] {
    let known = Dictionary(grouping: sessions.filter { $0.row.dir != nil }) { "\($0.machine):\($0.row.dir ?? "")" }
    return known.values.map { group in
      let first = group[0]
      let place = Workplace(machine: first.machine, path: first.row.dir ?? "", title: first.project ?? ((first.row.dir ?? "") as NSString).lastPathComponent, isLocal: first.isLocal,
                            project: first.project, face: first.face)
      let said = group.compactMap(\.quietSince).max() ?? .distantPast
      return (place, group.contains(where: \.presence.isBusy), said)
    }
    .sorted { ($0.1 ? 1 : 0, $0.2, $1.0.id) > ($1.1 ? 1 : 0, $1.2, $0.0.id) }.map(\.0)
  }
  func matches(_ query: String) -> Bool {
    let text = "\(title)\n\(path)\n\(machine)".lowercased()
    return query.lowercased().split(whereSeparator: \.isWhitespace).allSatisfy { text.contains($0) }
  }
}

/// Names that continue the ones already there: after `api-3-p2` comes `api-4-p2`.
enum SessionName {
  /// The stem, and the mark of the profile at the end when the name carries one.
  static func parts(_ name: String, profile: String) -> (stem: String, tag: String) {
    var (stem, tag) = (name, "")
    if profile != "default", name.hasSuffix(profile) {
      let head = name.dropLast(profile.count)
      let letters = head.reversed().prefix(while: \.isLetter).count
      let rest = head.dropLast(letters)
      // `api-2` under the profile `2` is the second `api`, not one marked with its profile.
      if rest.last == "-", rest.count > 1, letters > 0 || !profile.allSatisfy(\.isNumber) {
        stem = String(rest.dropLast())
        tag = String(name.dropFirst(stem.count))
      }
    }
    return (stem.replacing(#/-\d+$/#, with: ""), tag)
  }

  /// `taken` are names of the machine that are not free, those being created included.
  static func next(_ launch: Launch, after source: String? = nil, sessions: [Session], taken: Set<String> = []) -> String {
    let here = sessions.filter { $0.machine == launch.machine }
    let used = taken.union(here.map(\.name))
    func common(_ values: [String]) -> (value: String, count: Int)? {
      Dictionary(grouping: values) { $0 }.map { ($0.key, $0.value.count) }
        .max { ($0.1, $1.0.count, $1.0) < ($1.1, $0.0.count, $0.0) }
    }
    let own = source.map { parts($0, profile: launch.profile) }
    // Sessions of one folder that share a stem name it; one session does too, unless others differ.
    let stems = here.filter { $0.row.dir == launch.folder }.map { parts($0.name, profile: $0.profile).stem }
    let shared = common(stems).flatMap { $0.count > 1 || stems.count == 1 ? $0.value : nil }
    let stem = own?.stem ?? shared ?? folder(launch.folder)
    // The mark is the person's own habit: it is repeated only when most names of the profile have it.
    var tag = own?.tag ?? ""
    if tag.isEmpty, own == nil, launch.profile != "default" {
      let peers = sessions.filter { $0.agent == launch.agent && $0.profile == launch.profile }
      if let mark = common(peers.map { parts($0.name, profile: launch.profile).tag }), mark.count * 2 > peers.count { tag = mark.value }
    }
    if !used.contains(stem + tag) { return stem + tag }
    return (2...).lazy.map { "\(stem)-\($0)\(tag)" }.first { !used.contains($0) } ?? stem
  }
  private static func folder(_ path: String) -> String {
    let base = (path as NSString).lastPathComponent.lowercased().replacing(#/[^a-z0-9_-]+/#, with: "-")
    return base.isEmpty || base == "-" ? "session" : base
  }
}

/// Starts new sessions for the panel, the menus and the sheet.
@MainActor @Observable
final class Launcher {
  private(set) var starting: [Launch] = []
  var failure: String?
  private(set) var runtimes: [API.Runtime] = []
  private(set) var profiles: [Profile] = []
  @ObservationIgnored let fleet: FleetStore

  init(fleet: FleetStore) { self.fleet = fleet }

  func load() async {
    async let known = try? fleet.control.runtimes()
    async let people = try? fleet.control.profiles()
    if let known = await known, known != runtimes { runtimes = known }
    if let people = await people, people != profiles { profiles = people }
  }

  /// Everyone a session can run as here, the agents in use most first.
  var people: [Who] {
    let agents = Set(runtimes.filter { $0.availability == .configured }.map(\.runtime.rawValue)).subtracting(["custom"])
    let use = Dictionary(grouping: fleet.sessions, by: \.agent).mapValues(\.count)
    return agents.sorted { (use[$0] ?? 0, $1) > (use[$1] ?? 0, $0) }.flatMap { people($0, on: fleet.local) }
  }

  /// The profiles of one agent on a machine, each with the plan a session under it will spend.
  func people(_ agent: String, on machine: String) -> [Who] {
    names(agent, on: machine).map { profile in
      let account = account(agent, profile, on: machine)
      let own = machine == fleet.local ? profiles.first { $0.agent.rawValue == agent && $0.name == profile } : nil
      let link = account?.profiles.first { $0.machine == machine && $0.name == profile }
      return Who(agent: agent, mode: mode(agent), profile: profile, label: own?.label ?? link?.label, account: own?.email ?? account?.label,
                 limits: account?.limits, isSignedOut: link?.signedOutAt != nil)
    }
  }
  /// This Mac names the account of a profile itself; on another machine the fleet does.
  private func account(_ agent: String, _ profile: String, on machine: String) -> Account? {
    if machine == fleet.local, let email = profiles.first(where: { $0.agent.rawValue == agent && $0.name == profile })?.email {
      return fleet.accounts.first { $0.label == email && $0.provider.map(Self.program) == agent }
    }
    return accounts(of: agent).first { $0.profiles.contains { $0.machine == machine && $0.name == profile } }
  }
  private func accounts(of agent: String) -> [Account] { fleet.accounts.filter { $0.provider.map(Self.program) == agent } }

  /// What a machine calls the login the agent uses by itself.
  func stock(_ agent: String, on machine: String) -> String {
    let own = machine == fleet.local ? profiles.first { $0.agent.rawValue == agent && $0.source == .default }?.name : nil
    return own ?? accounts(of: agent).flatMap(\.profiles).first { $0.machine == machine && $0.profile == "default" }?.name ?? "default"
  }
  /// The same profile on another machine: the login the agent uses by itself may have another name there.
  func profile(of who: Who, on machine: String) -> String {
    who.profile == stock(who.agent, on: fleet.local) ? stock(who.agent, on: machine) : who.profile
  }

  /// Until the person chooses, the one whose session was busy last.
  var usual: String? {
    let latest = fleet.working.first { $0.isLocal } ?? fleet.idle.first { $0.isLocal }
    return latest.map { "\($0.agent)/\($0.row.profile ?? "default")" }
  }

  /// Profiles are listed by this Mac only; of another machine the ones its accounts and sessions name are known.
  func names(_ agent: String, on machine: String) -> [String] {
    let stock = stock(agent, on: machine)
    let known = machine == fleet.local ? profiles.filter { $0.agent.rawValue == agent }.map(\.name)
      : Set(accounts(of: agent).flatMap(\.profiles).filter { $0.machine == machine }.compactMap(\.name)
        + fleet.sessions.filter { $0.machine == machine && $0.agent == agent }.compactMap(\.row.profile)).sorted()
    return [stock] + known.filter { $0 != stock }
  }

  /// The way most sessions of the agent already run.
  func mode(_ agent: String) -> String? {
    let offered = runtimes.filter { $0.runtime.rawValue == agent && $0.availability == .configured }.map(\.mode.rawValue)
    let used = Dictionary(grouping: fleet.sessions.filter { $0.agent == agent }.compactMap(\.mode)) { $0 }.mapValues(\.count)
    return offered.max { (used[$0] ?? 0) < (used[$1] ?? 0) }
  }

  /// One more session in the same folder, of the same agent and on the same account.
  func like(_ session: Session) -> Launch {
    var launch = Launch(machine: session.machine, folder: session.row.dir ?? NSHomeDirectory(), agent: session.agent, mode: session.mode, profile: session.profile)
    launch.name = name(launch, after: session.name)
    return launch
  }
  /// One more session of a project, as the one busy there last. Its name follows the others of the folder.
  func more(in project: String) -> Launch? {
    let source = fleet.sessions.filter { $0.group == project && SessionAction.another.applies(to: $0) }.max {
      ($0.presence.isBusy ? 1 : 0, $0.quietSince ?? .distantPast, $1.id) < ($1.presence.isBusy ? 1 : 0, $1.quietSince ?? .distantPast, $0.id)
    }
    guard var launch = source.map(like) else { return nil }
    launch.name = name(launch)
    return launch
  }
  func name(_ launch: Launch, after source: String? = nil) -> String {
    SessionName.next(launch, after: source, sessions: fleet.sessions, taken: Set(starting.filter { $0.machine == launch.machine }.map(\.name)))
  }

  /// Returns the address once the session runs and the fleet knows it.
  func start(_ launch: Launch) async throws -> String {
    failure = nil
    starting.append(launch)
    defer { starting.removeAll { $0 == launch } }
    let folder = (launch.folder as NSString).expandingTildeInPath
    let address: String
    if launch.machine == fleet.local {
      address = try await fleet.control.create(
        runtime: .init(rawValue: launch.agent), mode: launch.mode == "app-server" ? nil : launch.mode.map(API.ControlSessionCreateInputMode.init(rawValue:)),
        name: launch.name, workspace: folder, profile: launch.profile == "default" ? nil : launch.profile).address
    } else {
      // Creation is each daemon's own; the command makes the trip to the other machine.
      address = "\(launch.machine):\(launch.name)"
      try await Command.run(["new", address, launch.folder, "--agent=\(launch.agent)"]
        + (launch.mode.map { $0 == "tui" ? [] : ["--runtime=\($0)"] } ?? [])
        + (launch.profile == "default" ? [] : ["--profile=\(launch.profile)"]))
    }
    await fleet.refreshed()
    return address
  }

  /// The program an account belongs to.
  private static func program(_ provider: String) -> String { ["anthropic": "claude", "chatgpt": "codex", "openai": "codex"][provider] ?? provider }
}
