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

  /// What a message to a terminal says, and how often its turn is stopped.
  private actor Terminal: StitchTransport {
    private(set) var typed: [String] = []
    private(set) var stops = 0
    func send(_ request: StitchRequest) async throws -> StitchResponse {
      if request.operation.hasSuffix(".session.keys"), let body = request.body { typed.append(String(decoding: body, as: UTF8.self)) }
      if request.operation.hasSuffix(".terminal.interrupt") { stops += 1 }
      return try await Control.standard.client.transport.send(request)
    }
  }

  /// A terminal takes keys alone: a picture reaches it as a file, and its turn is stopped by a key.
  @MainActor static func writesToTerminal() async throws {
    let terminal = Terminal()
    let fleet = FleetStore(control: Control(client: StitchClient(transport: terminal)))
    fleet.start()
    await wait("the fleet arrives for a terminal") { fleet.loaded && !fleet.sessions.isEmpty }
    guard let session = fleet.sessions.first(where: { $0.name == "atlas-tiles" }), let peer = session.peer,
          let drawing = NSImage(systemSymbolName: "photo", accessibilityDescription: nil)?.tiffRepresentation,
          let picture = Conversation.Picture(image: drawing) else { return expect(false, "a session and a picture are there") }
    let conversation = Conversation(fleet: fleet, session: session, peer: peer)
    conversation.open()
    defer { conversation.close() }
    await wait("a terminal session takes pictures") { conversation.acceptsImages }
    await wait("the turn before is over") { !conversation.canInterrupt }
    conversation.images = [picture]
    conversation.draft = "Look at this"
    conversation.send()
    await wait("the turn of a terminal can be stopped") { conversation.canInterrupt }
    let said = await terminal.typed
    let path = said.first.flatMap { $0.replacing("\\/", with: "/").firstMatch(of: /Look at this\\nImage: (\/[^"\\]+\.png)/) }.map { String($0.1) }
    expect(path.map { FileManager.default.contents(atPath: $0) } == picture.data, "the message names a file with the picture: \(said)")
    if let path { try? FileManager.default.removeItem(atPath: path) }
    try await conversation.interrupt()
    await wait("and it stops") { !conversation.canInterrupt }
    let stops = await terminal.stops
    expect(stops == 1, "with one request: \(stops)")
  }

  /// From a pasteboard of its own: the clipboard belongs to whoever sits at the Mac.
  @MainActor static func pastes() {
    var (text, pictures) = ("", [Conversation.Picture]())
    let composer = ComposerText(
      text: Binding { text } set: { text = $0 }, placeholder: "", acceptsImages: true, send: { _ in }, paste: { pictures += $0 }, suggest: { _ in false })
    let coordinator = composer.makeCoordinator()
    let scroll = ComposerScroll()
    let field = scroll.field
    (field.delegate, field.owner) = (coordinator, coordinator)
    let board = NSPasteboard(name: .init("StitchMuxDesktop.Checks.\(ProcessInfo.processInfo.processIdentifier)"))
    defer { board.releaseGlobally() }
    func paste(_ type: NSPasteboard.PasteboardType, _ data: Data) {
      board.declareTypes([type], owner: nil)
      board.setData(data, forType: type)
      field.paste(from: board)
    }
    paste(.string, Data("Make it".utf8))
    paste(.string, Data(" wider.".utf8))
    expect(text == "Make it wider." && field.string == text && pictures.isEmpty, "pasted text stands in the message: \(text)")
    guard let drawing = NSImage(systemSymbolName: "photo", accessibilityDescription: nil)?.tiffRepresentation else { return expect(false, "there is a picture") }
    paste(.tiff, drawing)
    expect(text == "Make it wider." && pictures.count == 1, "a pasted picture stands beside it: \(pictures.count)")
  }
}
