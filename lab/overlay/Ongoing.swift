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
    let choices = Choices()
    let fleet = FleetStore(control: Control(client: StitchClient(transport: choices)))
    fleet.start()
    await wait("the fleet arrives for a choice") { fleet.loaded && !fleet.sessions.isEmpty }
    guard let session = fleet.sessions.first(where: { $0.name == "atlas-tiles" }), let peer = session.peer else { return expect(false, "it is there") }
    let conversation = Conversation(fleet: fleet, session: session, peer: peer)
    conversation.open()
    await wait("a terminal session takes a choice") { conversation.setsTerminalModel }
    let models = try await fleet.control.models(peer).filter { !$0.id.hasPrefix("default") }
    let before = conversation.terminalModel?.model
    expect(models.contains { $0.displayName != before }, "there is another model")
    let host = NSHostingView(rootView: ModelMenu(conversation: conversation, actions: SessionActions(fleet: fleet)).frame(width: 300, height: 40))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 40), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    HiddenScreen.show(window)
    let known = Set(NSApp.windows.map(ObjectIdentifier.init))
    await wait("the name of the model is on the screen") { window.occlusionState.contains(.visible) }
    click(host, in: window)
    var list: NSWindow? { NSApp.windows.first { !known.contains(ObjectIdentifier($0)) && $0.isVisible } }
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

  private enum Way: String, CaseIterable { case now, queued, held, person }
  @MainActor static func presses(_ times: Int) async throws {
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives") { fleet.loaded && !fleet.sessions.isEmpty }
    guard let session = fleet.sessions.first(where: { $0.name == "atlas-tiles" }), let peer = session.peer else { return expect(false, "it is there") }
    let conversation = Conversation(fleet: fleet, session: session, peer: peer)
    conversation.open()
    await wait("a terminal session takes a choice") { conversation.setsTerminalModel }
    for way in Way.allCases {
      var lost = 0
      var told = 0
      for n in 1...times {
        let host = NSHostingView(rootView: ModelMenu(conversation: conversation, actions: SessionActions(fleet: fleet)).frame(width: 300, height: 40))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 40), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        HiddenScreen.show(window)
        let known = Set(NSApp.windows.map(ObjectIdentifier.init))
        for _ in 0..<800 where !window.occlusionState.contains(.visible) { try? await Task.sleep(for: .milliseconds(5)) }
                let place = host.convert(NSPoint(x: host.bounds.midX, y: host.bounds.midY), to: nil)
        func event(_ type: NSEvent.EventType) -> NSEvent {
          NSEvent.mouseEvent(with: type, location: place, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                             windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
        }
        switch way {
        case .now: click(host, in: window)
        case .held:
          nonisolated(unsafe) let up = event(.leftMouseUp)
          nonisolated(unsafe) let app = NSApp!
          DispatchQueue.global().asyncAfter(deadline: .now() + 0.08) { app.postEvent(up, atStart: false) }
          window.sendEvent(event(.leftMouseDown))
        case .person:
          NSApp.postEvent(event(.leftMouseDown), atStart: false)
          try? await Task.sleep(for: .milliseconds(80))
          NSApp.postEvent(event(.leftMouseUp), atStart: false)
        case .queued:
          NSApp.postEvent(event(.leftMouseDown), atStart: false)
          NSApp.postEvent(event(.leftMouseUp), atStart: false)
        }
        var list: NSWindow? { NSApp.windows.first { !known.contains(ObjectIdentifier($0)) && $0.isVisible } }
        let start = ContinuousClock.now
        var rounds = 0
        while list == nil, start.duration(to: .now) < .milliseconds(1500) { try? await Task.sleep(for: .milliseconds(10)); rounds += 1 }
        if list == nil {
          lost += 1
          if told < 6 {
            told += 1
            let waits = NSApp.nextEvent(matching: .leftMouseUp, until: .distantPast, inMode: .default, dequeue: false) != nil
            say("  \(way) \(n): lost, \(rounds) rounds in 1.5 s, an end of a press in the queue: \(waits), mode \(CFRunLoopCopyCurrentMode(CFRunLoopGetMain()).map { $0.rawValue as String } ?? "-")")
            NSApp.postEvent(event(.leftMouseUp), atStart: false)
            try? await Task.sleep(for: .milliseconds(700))
            say("  after another end of it: \(list != nil)")
            if list == nil { click(host, in: window); try? await Task.sleep(for: .milliseconds(700)); say("  after another press: \(list != nil)") }
          }
        }
        list?.close()
        window.close()
        try? await Task.sleep(for: .milliseconds(20))
      }
      say("\(way): \(lost) of \(times) lost")
    }
  }
}
