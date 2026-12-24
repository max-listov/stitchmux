import AppKit
import SwiftUI

/// What goes on over the composer, pressed the way a reader does it.
extension Checks {
  @MainActor static func opensOngoing() async {
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives for what goes on") { fleet.loaded && !fleet.sessions.isEmpty }
    guard let work = fleet.sessions.first(where: { $0.name == "checkout-tests" })?.ongoing, let release = work.lines.first?.run else {
      return expect(false, "the invented release goes on")
    }
    expect(release.steps?.map(\.state.rawValue).prefix(4) == ["passed", "passed", "running", "pending"], "a release tells its stages")
    expect(work.lines.contains { !$0.opens } && work.lines.first?.opens == true, "a line opens only when there is more to it")

    let host = NSHostingView(rootView: OngoingStrip(work: work, room: 1000).frame(width: 340))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 340, height: 900), styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    // The strip stands at the bottom, as it does over the composer.
    let root = NSView(frame: NSRect(x: 0, y: 0, width: 340, height: 900))
    window.contentView = root
    host.translatesAutoresizingMaskIntoConstraints = false
    root.addSubview(host)
    NSLayoutConstraint.activate([host.leadingAnchor.constraint(equalTo: root.leadingAnchor), host.bottomAnchor.constraint(equalTo: root.bottomAnchor)])
    HiddenScreen.show(window)
    // On macOS 26 a press in the same moment the window is shown is lost. A person presses what is there.
    await wait("the strip is on the screen") { host.frame.height > 60 && window.occlusionState.contains(.visible) }
    let closed = host.frame.height
    // The words of the first line, not the arrow at its end: the whole line is the button.
    func press() { click(NSPoint(x: 90, y: root.convert(host.bounds, from: host).maxY - 17), in: window) }
    press()
    let open = closed + CGFloat(release.steps?.count ?? 99) * 20
    await wait("a press shows every stage of the release: \(closed) → \(host.frame.height) of \(open)") { host.frame.height >= open }
    press()
    await wait("and one more hides them") { host.frame.height == closed }
    window.close()
  }

  /// Counts the models asked for on their way: the invented daemon answers the same choice twice with the same words.
  private actor Choices: StitchTransport {
    private(set) var count = 0
    func send(_ request: StitchRequest) async throws -> StitchResponse {
      if request.operation.hasSuffix(".terminal.model") { count += 1 }
      return try await Control.standard.client.transport.send(request)
    }
  }

  /// The model of a session in a terminal is chosen by a press on its line, and is what the session then says of itself.
  @MainActor static func choosesModel() async throws {
    let began = ContinuousClock.now
    func note(_ words: String) { say("  [\(began.duration(to: .now).formatted(.units(allowed: [.seconds], fractionalPart: .show(length: 2))))] \(words)") }
    let choices = Choices()
    let fleet = FleetStore(control: Control(client: StitchClient(transport: choices)))
    fleet.start()
    await wait("the fleet arrives for a choice") { fleet.loaded && !fleet.sessions.isEmpty }
    guard let session = fleet.sessions.first(where: { $0.name == "atlas-tiles" }), let peer = session.peer else { return expect(false, "it is there") }
    let conversation = Conversation(fleet: fleet, session: session, peer: peer)
    conversation.open()
    note("the fleet is here")
    await wait("a terminal session takes a choice") { conversation.setsTerminalModel }
    note("takes a choice")
    let models = try await fleet.control.models(peer).filter { !$0.id.hasPrefix("default") }
    let before = conversation.terminalModel?.model
    expect(models.contains { $0.displayName != before }, "there is another model")
    let host = NSHostingView(rootView: ModelMenu(conversation: conversation, actions: SessionActions(fleet: fleet)).frame(width: 300, height: 40))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 40), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    func state() -> String {
      let windows = NSApp.windows.filter { $0.isVisible || $0.className.contains("opover") }.map { "\($0.className) \(Int($0.frame.width))x\(Int($0.frame.height)) visible=\($0.isVisible) seen=\($0.occlusionState.contains(.visible)) key=\($0.isKeyWindow) alpha=\($0.alphaValue)" }
      return "sets=\(conversation.setsTerminalModel) running=\(conversation.session?.row.running == true) active=\(NSApp.isActive) front=\(NSWorkspace.shared.frontmostApplication?.localizedName ?? "-") windows=\(windows)"
    }
    note("before it is shown: \(state())")
    HiddenScreen.show(window)
    let known = Set(NSApp.windows.map(ObjectIdentifier.init))
    await wait("the name of the model is on the screen") { window.occlusionState.contains(.visible) }
    note("the press: \(state())")
    click(host, in: window)
    var list: NSWindow? { NSApp.windows.first { !known.contains(ObjectIdentifier($0)) && $0.isVisible } }
    var last = ""
    for _ in 0..<160 {
      let now = state()
      if now != last { note(now); last = now }
      if list?.frame.height ?? 0 > CGFloat(models.count) * 36 { break }
      try? await Task.sleep(for: .milliseconds(25))
    }
    if list == nil {
      note("NOTHING OPENED, pressed again")
      click(host, in: window)
      for _ in 0..<160 {
        let now = state()
        if now != last { note(now); last = now }
        if list?.frame.height ?? 0 > CGFloat(models.count) * 36 { break }
        try? await Task.sleep(for: .milliseconds(25))
      }
    }
    await wait("the models are listed in full") { list?.frame.height ?? 0 > CGFloat(models.count) * 36 }
    try? await Task.sleep(for: .milliseconds(500))
    guard let list else { return window.close() }
    // The last line: the model it has stands first, with a menu of efforts below it.
    click(NSPoint(x: 140, y: 42), in: list)
    await wait("a press on another model sets it") { conversation.terminalModel?.model == models.last?.displayName }
    let chosen = conversation.terminalModel
    // The efforts have come under that line, and it stands higher by them. A press on them opens a menu that waits for a person.
    try? await Task.sleep(for: .milliseconds(500))
    click(NSPoint(x: 140, y: 69), in: list)
    try? await Task.sleep(for: .milliseconds(1500))
    let asked = await choices.count
    expect(chosen?.effort != nil && conversation.terminalModel == chosen && asked == 1, "and a press on the one it has asks for nothing: \(asked) choices were sent")
    list.close()
    window.close()
  }
}
