import AppKit
import Observation

/// Carries out actions on sessions: asks first where it must, shows what is under way, and says
/// what went wrong.
@MainActor @Observable
final class SessionActions {
  /// Sessions something is being done to, and what.
  private(set) var busy: [String: SessionAction] = [:]
  let fleet: FleetStore
  let launcher: Launcher
  @ObservationIgnored var window: () -> NSWindow? = { nil }
  @ObservationIgnored var openSession: (String) -> Void = { _ in }
  @ObservationIgnored var showText: (_ title: String, _ text: String) -> Void = { _, _ in }

  init(fleet: FleetStore) {
    self.fleet = fleet
    launcher = Launcher(fleet: fleet)
  }

  private var control: Control { fleet.control }

  func run(_ action: SessionAction, on sessions: [Session]) {
    let targets = sessions.filter { action.applies(to: $0) }
    guard let first = targets.first else { return }
    Task {
      if let question = action.question(targets) {
        guard await confirm(question.title, question.detail, button: question.button, isDestructive: action.isDestructive) else { return }
      }
      switch action {
      case .copyAddress:
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(targets.map(\.id).joined(separator: "\n"), forType: .string)
      case .finder:
        if let dir = first.row.dir { NSWorkspace.shared.open(URL(filePath: dir, directoryHint: .isDirectory)) }
      default: await perform(action, action.isSingle ? [first] : targets)
      }
    }
  }

  /// One more session of a project, from its heading in the sidebar.
  func startMore(in project: String) {
    attempt("The session was not started") { [self] in
      await launcher.load()
      if let launch = launcher.more(in: project) { openSession(try await launcher.start(launch)) }
    }
  }

  private func perform(_ action: SessionAction, _ sessions: [Session]) async {
    // A value is asked for before anything starts, so a cancelled question leaves no trace.
    guard let value = await value(action, sessions[0]) else { return }
    for session in sessions { busy[session.id] = action }
    var failures: [(Session, String)] = []
    await withTaskGroup(of: (Session, String?).self) { group in
      for session in sessions {
        group.addTask {
          do {
            try await self.act(action, session, value)
            return (session, nil)
          } catch { return (session, Trouble.text(error)) }
        }
      }
      for await (session, failure) in group {
        busy[session.id] = nil
        if let failure { failures.append((session, failure)) }
      }
    }
    fleet.refresh()
    if !failures.isEmpty {
      let title = failures.count == 1 ? "“\(failures[0].0.name)” — \(action.title.replacing("…", with: "")) failed"
        : "\(action.title.replacing("…", with: "")) failed for \(failures.count) of \(sessions.count) sessions"
      tell(title, failures.map { sessions.count == 1 ? $0.1 : "\($0.0.id): \($0.1)" }.joined(separator: "\n"))
    }
  }

  /// The value an action needs: a name, a folder. Nil when the person cancelled; empty when none is needed.
  private func value(_ action: SessionAction, _ session: Session) async -> String? {
    switch action {
    case .rename:
      return await ask("Rename “\(session.name)”", "The conversation, folder and settings stay.", value: session.name, button: "Rename")
        .flatMap { $0 == session.name || $0.isEmpty ? nil : $0 }
    case .fork:
      return await ask("Fork “\(session.name)”", "The new session starts with everything said so far.", value: "\(session.name)-fork", button: "Fork")
        .flatMap { $0.isEmpty ? nil : $0 }
    case .role:
      return await ask("Role of “\(session.name)”", "Letters can be addressed to \(session.machine):@role. Leave it empty to clear the role.",
                       value: session.row.role ?? "", button: "Set", allowsEmpty: true)
    case .permissionMode:
      return await ask("Permission mode of “\(session.name)”", "It applies at the next start. Leave it empty to use this Mac’s default.",
                       value: "", placeholder: "default, plan, acceptEdits, bypassPermissions", button: "Set", allowsEmpty: true)
    case .directory where !session.isLocal:
      return await ask("Folder of “\(session.name)” on \(session.machine)", "The full path there. It applies at the next start.",
                       value: session.row.dir ?? "", button: "Move").flatMap { $0.isEmpty ? nil : $0 }
    case .directory: return choose(folder: true, session.row.dir, "Move")
    case .environment: return choose(folder: false, session.row.envFile?.path ?? session.row.dir, "Use File")
    default: return ""
    }
  }

  private func act(_ action: SessionAction, _ session: Session, _ value: String) async throws {
    switch action {
    case .terminal: return try Command.openTerminal(["attach", session.id])
    case .shell:
      try await Command.run(["window", session.id])
      return try Command.openTerminal(["attach", session.id])
    case .screen:
      let text = try await Command.run(["logs", session.id, "200"])
      return showText("Terminal screen of \(session.name)", text)
    case .another:
      await launcher.load()
      return openSession(try await launcher.start(launcher.like(session)))
    case .role: _ = try await Command.run(["role", session.id, value.isEmpty ? "--none" : value])
    case .directory: _ = try await Command.run(["dir", session.id, value])
    case .environment: _ = try await Command.run(["env-file", session.name, value])
    case .permissionMode: _ = try await Command.run(["mode", session.name, value.isEmpty ? "default" : value])
    case .routerOn: _ = try await Command.run(["router", "on", session.name])
    case .routerOff: _ = try await Command.run(["router", "off", session.name])
    case .renew: _ = try await Command.run(["renew", session.name])
    default: try await control(action, session, value)
    }
  }

  private func control(_ action: SessionAction, _ session: Session, _ value: String) async throws {
    guard let peer = session.peer else {
      throw Command.Failure(text: "The session has no conversation yet. Start it in a terminal first.")
    }
    func registration() async throws -> String {
      if let known = session.registration { return known }
      guard let read = try await control.session(peer).registrationGeneration else {
        throw Command.Failure(text: "The session is not registered with the daemon.")
      }
      return read
    }
    func generation() async throws -> String { try await control.readNative(peer, after: nil).generation }
    switch action {
    case .wake: try await control.wake(peer, registration: registration())
    case .start: try await control.start(peer)
    case .stop: try await control.stop(peer)
    case .restart: try await control.restart(peer)
    case .remove: try await control.remove(peer)
    case .archive: try await control.archive(peer)
    case .pin: try await control.pin(peer, true)
    case .unpin: try await control.pin(peer, false)
    case .chatOn: try await control.chat(peer, enabled: true)
    case .chatOff: try await control.chat(peer, enabled: false)
    case .rename: openSession(try await control.rename(peer, to: value).address)
    case .compact: try await control.compact(peer, registration: registration(), generation: generation())
    case .fork:
      openSession(try await control.fork(peer, registration: registration(), generation: generation(), name: value).address)
    case .sleep:
      let known = try await registration()
      do { try await control.sleep(peer, registration: known, force: false) } catch StitchClientError.server(let refusal) where Self.policies.contains(refusal.code) {
        // A policy is the person's to override; work in progress is not.
        guard await confirm("Put “\(session.name)” to sleep anyway?", refusal.message, button: "Put to Sleep") else { return }
        try await control.sleep(peer, registration: known, force: true)
      }
    default: break
    }
  }
  private static let policies: Set<StitchServerError.Code> = [.pinnedSession, .minAwakePerProfile]

  /// Runs something that belongs to no session and says when it failed.
  func attempt(_ title: String, _ work: @escaping () async throws -> Void) {
    Task {
      do { try await work() } catch { tell(title, Trouble.text(error)) }
    }
  }

  // MARK: Questions

  func confirm(_ title: String, _ detail: String, button: String, isDestructive: Bool = false) async -> Bool {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    alert.addButton(withTitle: button).hasDestructiveAction = isDestructive
    alert.addButton(withTitle: "Cancel")
    return await present(alert) == .alertFirstButtonReturn
  }
  func tell(_ title: String, _ detail: String) {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = String(detail.prefix(1500))
    alert.alertStyle = .warning
    Task { _ = await present(alert) }
  }
  private func ask(_ title: String, _ detail: String, value: String, placeholder: String = "", button: String,
                   allowsEmpty: Bool = false) async -> String? {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    let field = NSTextField(string: value)
    field.placeholderString = placeholder
    field.frame = NSRect(x: 0, y: 0, width: 300, height: 24)
    alert.accessoryView = field
    alert.window.initialFirstResponder = field
    alert.addButton(withTitle: button)
    alert.addButton(withTitle: "Cancel")
    guard await present(alert) == .alertFirstButtonReturn else { return nil }
    let answer = field.stringValue.trimmed
    return answer.isEmpty && !allowsEmpty ? nil : answer
  }
  private func present(_ alert: NSAlert) async -> NSApplication.ModalResponse {
    if let window = window(), window.attachedSheet == nil { return await alert.beginSheetModal(for: window) }
    NSApp.activate()
    return alert.runModal()
  }
  private func choose(folder: Bool, _ start: String?, _ button: String) -> String? {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = folder
    panel.canChooseFiles = !folder
    panel.showsHiddenFiles = !folder
    panel.prompt = button
    if let start { panel.directoryURL = URL(filePath: start) }
    return panel.runModal() == .OK ? panel.url?.path(percentEncoded: false) : nil
  }
}
