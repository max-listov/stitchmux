import AppKit
import Foundation

/// Calls every operation the app has against the invented daemon, which holds each request and answer
/// to the real schemas. The types are generated from them; what is checked is how the app asks.
@MainActor
final class Contract {
  private let control = Control.standard
  private func attempt(_ name: String, _ body: () async throws -> Void) async {
    do { try await body() } catch { Checks.expect(false, "\(name): \(Trouble.text(error))") }
  }
  private func first<Item>(_ count: Int, _ stream: AsyncThrowingStream<Item, Error>) async throws -> [Item] {
    var items: [Item] = []
    for try await item in stream {
      items.append(item)
      if items.count == count { break }
    }
    return items
  }

  func run() async throws {
    let rows = try await control.sessions().sessions
    _ = try await control.fleet()
    func row(_ name: String) throws -> ControlRow {
      guard let row = rows.first(where: { $0.identity.session == name }) else { throw Command.Failure(text: "no \(name)") }
      return row
    }
    let rich = try row("checkout-flow"), asks = try row("catalog-search"), menu = try row("atlas-tiles"), idle = try row("notes-sync")
    let peer = rich.identity
    let registration = rich.registrationGeneration ?? ""

    await attempt("session") { _ = try await control.session(peer) }
    await attempt("identities") { _ = try await control.identities() }
    await attempt("project picture") {
      let rows = try await control.identities()
      guard let row = rows.first(where: { $0.project == "atlas" }), let face = row.presentation, let digest = face.asset?.sha256
      else { return Checks.expect(false, "a project declares its face") }
      let bytes = try await control.picture(row.address, digest: digest)
      let small = bytes.flatMap(ProjectPictures.shrink).flatMap(NSBitmapImageRep.init(data:))
      Checks.expect(small?.pixelsWide == 96, "a drawing becomes a small picture")
      Checks.expect((small?.colorAt(x: 48, y: 8)?.alphaComponent ?? 0) > 0.9, "the picture is not empty")
      Checks.expect(rows.contains { $0.project == nil && $0.presentation == nil }, "a folder of no project has no face")
    }
    await attempt("watch") { _ = try await first(1, control.watch()) }
    await attempt("transcript") {
      let end = try await control.transcript(peer, .tail(200))
      let before = try await control.transcript(peer, .before(Int(end.window.firstLine), limit: 200))
      Checks.expect(before.window.lastLine == end.window.firstLine - 1, "pages meet without a gap")
      for try await event in control.watchTranscript(peer) {
        guard case .opened(let opened) = event else { return Checks.expect(false, "a stream begins with what is stored") }
        Checks.expect(opened.messages.map(\.id) == end.messages.map(\.id), "the end reads the same both ways")
        break
      }
      guard let agent = end.messages.compactMap(\.agent).last else { return Checks.expect(false, "a subagent is named") }
      _ = try await control.transcript(peer, .tail(50), agent: agent.id)
      if let none = rows.first(where: { $0.identity.session == "atlas-import" }) {
        _ = try await control.transcript(none.identity, .tail(50))
      }
    }

    // A running native session: what it says, wants and offers.
    let native = try await control.readNative(peer, after: nil)
    await attempt("native") {
      _ = try await first(1, control.watchNative(peer))
      let next = try await control.readNative(peer, after: .init(generation: native.generation, sequence: native.sequence))
      Checks.expect(next.reset == nil, "a cursor continues where it stopped")
      if let held = rows.first(where: { $0.deliveryHold != nil }) { _ = try await control.readNative(held.identity, after: nil) }
    }
    await attempt("requests") {
      let snapshot = try await control.readNative(asks.identity, after: nil)
      Checks.expect(snapshot.pending.count == 2, "an approval and a question wait")
      for request in snapshot.pending {
        let answers = request.questions.isEmpty ? nil : ["ranking": ["stock"]]
        let outcome = try await control.respond(asks.identity, generation: snapshot.generation, request: request,
                                                decision: request.decisions.first, answers: answers)
        Checks.expect(outcome == .submitted, "the answer is taken")
      }
    }
    await attempt("terminal menu") {
      let prompt = try await control.terminalPrompt(menu.identity)
      _ = try await control.terminalPrompt(peer)
      guard let observation = prompt.observationId, let option = prompt.menu?.options.first else {
        return Checks.expect(false, "the menu is read")
      }
      try await control.answerTerminal(menu.identity, observation: observation, option: option.id)
      try await control.type(menu.identity, text: "hello")
    }
    await attempt("sending") {
      let picture = try await control.attach(peer, image: Data(repeating: 7, count: 500_000), mediaType: .imagePng)
      Checks.expect(picture.bytes == 500_000, "a picture arrives in parts")
      _ = try await control.send(peer, registration: registration, text: "hello", images: [picture])
      if let held = rows.first(where: { $0.deliveryHold != nil }) {
        _ = try await control.send(held.identity, registration: held.registrationGeneration, text: "hello", images: [], now: true)
      }
      let turn = rich.turn?.id ?? ""
      try await control.steer(peer, registration: registration, generation: native.generation, turn: turn, text: "faster", images: [])
      try await control.interrupt(peer, generation: native.generation, turn: turn)
      if let waiting = try await control.pendingMessages(peer).first {
        Checks.expect(waiting.hurryable == true, "a letter that waits for the turn can be sent now")
        Checks.expect(try await control.sendMessageNow(peer, waiting.messageId) == .now, "a waiting message is sent now")
        Checks.expect(try await control.cancelMessage(waiting.messageId) == .cancelled, "a waiting message is withdrawn")
      }
    }
    await attempt("model") {
      let catalog = try await control.models(peer)
      Checks.expect(catalog.count == 3, "every page of the catalogue is read")
      let selection = try await control.selection(peer, registration: registration)
      var options = selection.options
      options.effort = "low"
      let chosen = try await control.select(peer, registration: registration, revision: selection.revision, options: options)
      Checks.expect(chosen.options.effort == "low", "the effort is chosen")
    }
    await attempt("model in a terminal") {
      Checks.expect(menu.driverCapabilities?.terminalModel == true, "a terminal session says its model can be changed")
      try await control.setTerminalModel(menu.identity, model: "Haiku 5.5", effort: "low")
    }
    await attempt("permissions") {
      let now = try await control.permission(peer, registration: registration)
      let next = try await control.setPermission(peer, registration: registration, from: now.native?.mode ?? .default, to: .plan)
      Checks.expect(next.native?.mode == .plan, "the permission mode is chosen")
    }
    await attempt("commands") {
      let commands = try await control.commands(peer)
      try await control.run(peer, command: commands[0].name, arguments: "the plan")
      try await control.compact(peer, registration: registration, generation: native.generation)
    }
    await attempt("tool servers") {
      let servers = try await control.toolServers(peer)
      try await control.toolServer(peer, servers[0].name, action: .reconnect)
      try await control.stopBackground(peer, call: "call-dev")
    }
    await attempt("rewind") {
      let id = UUID().uuidString.lowercased()
      _ = try await control.rewind(peer, message: id, dryRun: true)
      _ = try await control.rewind(idle.identity, message: id, dryRun: true)
    }

    // The life of a session.
    await attempt("life") {
      let target = idle.identity, key = idle.registrationGeneration ?? ""
      try await control.start(target)
      try await control.sleep(target, registration: key, force: false)
      try await control.wake(target, registration: key)
      try await control.restart(target)
      try await control.pin(target, true)
      do {
        try await control.sleep(target, registration: key, force: false)
        Checks.expect(false, "a pin keeps a session awake")
      } catch StitchClientError.server(let refusal) { Checks.expect(refusal.code == .pinnedSession, "the pin is the reason, not \(refusal.code)") }
      try await control.sleep(target, registration: key, force: true)
      try await control.pin(target, false)
      try await control.chat(target, enabled: true)
      try await control.archive(target)
      let made = try await control.create(runtime: .claude, mode: nil, name: "checks-new", workspace: "/Users/user/code", profile: nil)
      let copy = try await control.fork(made, registration: key, generation: UUID().uuidString.lowercased(), name: "checks-copy")
      try await control.stop(copy)
      try await control.remove(copy)
      try await control.remove(made)
      _ = try await control.sleepIdle(minutes: 1, dryRun: true)
    }
    await attempt("a wrong identity") {
      var wrong = peer
      wrong.threadId = UUID().uuidString.lowercased()
      do {
        _ = try await control.session(wrong)
        Checks.expect(false, "another conversation under the same name is refused")
      } catch StitchClientError.server(let refusal) { Checks.expect(refusal.code == .identityMismatch, "refused as \(refusal.code)") }
    }

    // Everything else.
    await attempt("letters") {
      _ = try await control.letters(limit: 200)
      _ = try await first(2, control.watchLetters(since: nil))
      _ = try await control.sendLetter(to: "server:nightly-reports", text: "hello", task: "t")
      _ = try await control.sendLetter(to: "laptop:helper", text: "hello", task: nil)
    }
    await attempt("search") {
      let frames = try await first(4, control.search(.init(pattern: "total", roles: [.user], providers: [.claude], project: "storefront", since: "7d")))
      if case .end = frames.last {} else { Checks.expect(false, "a search says when it has ended") }
    }
    await attempt("usage") {
      _ = try await control.usage(since: .now.addingTimeInterval(-6 * 86_400), hourly: false)
      _ = try await control.usage(since: .now.addingTimeInterval(-86_400), hourly: true)
    }
    await attempt("machine") {
      _ = try await control.runtimes()
      _ = try await control.host.hostDoctor()
      _ = try await control.performance()
      _ = try await control.host.accountProbe(input: .init(force: true))
    }
    await attempt("external") {
      let threads = try await control.externalThreads().sessions
      _ = try await control.externalHistory(threads[0])
      for (thread, mode) in [(threads[0], API.ControlExternalAdoptInputMode.takeover), (threads[1], .cold)] {
        let taken = try await control.adopt(thread, mode: mode)
        try await control.remove(taken)
      }
    }
    await attempt("profiles") {
      _ = try await control.profiles()
      _ = try await control.host.profileCreate(input: .init(agent: .claude, profile: "checks"))
      for agent in API.Agent.allCases {
        let answer = SignIn(try await control.host.profileAuthStart(input: .init(agent: agent, profile: "default")))
        Checks.expect(answer.isDone || answer.page != nil || answer.command != nil, "\(agent.rawValue) says how to sign in")
      }
      _ = try await control.host.profileAuthRespond(input: .init(
        agent: .antigravity, profile: "default", flowId: UUID().uuidString.lowercased(), codeOrUrl: "code"))
      _ = try await control.host.profileAuthLogout(input: .init(agent: .claude, profile: "checks"))
    }
    await attempt("grants") {
      let request = try await control.host.grantRequestList().requests[0]
      _ = try await control.host.grantRequestDeny(input: .init(requestId: request.requestId))
      _ = try await control.host.grantRequestApprove(input: .init(requestId: request.requestId))
      let grant = try await control.host.grantList().grants[0]
      _ = try await control.host.grantRevoke(input: .init(grantId: grant.grantId))
      _ = try await control.host.grantList()
    }
  }
}
