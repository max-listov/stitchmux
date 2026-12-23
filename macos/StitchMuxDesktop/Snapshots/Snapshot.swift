import AppKit
import SwiftUI

/// Photographs the app's live windows into PNG files on the hidden screen: every page, light and dark,
/// then the scenes. Usage: Snapshots <output folder> [story|live], beside the invented daemon; `story` takes the
/// pictures of the README instead, and `live` those of the sessions this Mac has.
@main
enum Snapshot {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    HiddenScreen.guardWindows()
    // As on a Mac with a trackpad, whatever this one has.
    UserDefaults.standard.setVolatileDomain(["AppleShowScrollBars": "WhenScrolling"], forName: UserDefaults.argumentDomain)
    // A program outside a bundle has no icon; `app.ts` leaves ours in the folder it starts this one in.
    app.applicationIconImage = NSImage(contentsOfFile: "shot.png")
    let output = URL(filePath: CommandLine.arguments[1])
    Task { @MainActor in
      do { try await draw(to: output) } catch {
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        exit(1)
      }
      exit(0)
    }
    app.run()
  }

  @MainActor private static func draw(to output: URL) async throws {
    let fleet = FleetStore()
    let notifier = Notifier()
    fleet.start()
    for _ in 0..<200 where !fleet.loaded || fleet.sessions.isEmpty { try await pause(50) }
    guard fleet.loaded else { throw Command.Failure(text: "The invented daemon did not answer") }

    let launcher = Launcher(fleet: fleet)
    await launcher.load()
    for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
      NSApp.appearance = NSAppearance(named: appearance)
      for variant in 0...3 {
        LabVariant.current = variant
        let memory = UserDefaults(suiteName: "StitchMux.Snapshots") ?? .standard
        memory.removePersistentDomain(forName: "StitchMux.Snapshots")
        let main = MainWindow(fleet: fleet, notifier: notifier, navigation: Navigation(defaults: memory))
        fleet.onChange = { main.follow() }
        let window = main.prepare()
        window.setContentSize(NSSize(width: 1280, height: 800))
        HiddenScreen.show(window)
        main.navigation.showsInspector = false
        main.go(.session("desk:checkout-flow"))
        main.open("desk:catalog-search", .right)
        main.open("desk:storefront-docs", .below)
        try await pause(1_800)
        try await save(window, output.appending(path: "\(look)-\(variant)-panes.png"))
        window.setContentSize(NSSize(width: 1000, height: 800))
        try await pause(700)
        try await save(window, output.appending(path: "\(look)-\(variant)-narrow.png"))
        window.setContentSize(NSSize(width: 1280, height: 800))
        main.go(.session("desk:catalog-search"))
        try await pause(1_500)
        try await save(window, output.appending(path: "\(look)-\(variant)-whole.png"))
        window.close()
      }
    }
    if getpid() != 0 { return }
    if CommandLine.arguments.last == "story" {
      NSApp.appearance = NSAppearance(named: .darkAqua)
      let memory = UserDefaults(suiteName: "StitchMux.Story") ?? .standard
      memory.removePersistentDomain(forName: "StitchMux.Story")
      let main = MainWindow(fleet: fleet, notifier: notifier, navigation: Navigation(defaults: memory))
      fleet.onChange = { main.follow() }
      return try await Story(launcher: launcher, fleet: fleet, main: main, folder: output).tell()
    }
    if CommandLine.arguments.last == "live" { return try await Live(launcher: launcher, fleet: fleet, notifier: notifier, folder: output).look() }
    for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
      NSApp.appearance = NSAppearance(named: appearance)
      func file(_ name: String) -> URL { output.appending(path: "\(name)-\(look).png") }

      try await save(alone(PanelView(launcher: launcher, state: PanelState(), open: { _ in }, chooseAll: {}, quit: {})), file("panel"))
      let launching = PanelState()
      launching.isLaunching = true
      try await save(alone(PanelView(launcher: launcher, state: launching, open: { _ in }, chooseAll: {}, quit: {})), file("panel-new"))

      // A board of its own, empty: what an earlier run left must not be in the pictures.
      let memory = UserDefaults(suiteName: "StitchMux.Snapshots") ?? .standard
      memory.removePersistentDomain(forName: "StitchMux.Snapshots")
      let main = MainWindow(fleet: fleet, notifier: notifier, navigation: Navigation(defaults: memory))
      fleet.onChange = { main.follow() }
      let window = main.prepare()
      window.setContentSize(NSSize(width: 1280, height: 800))
      HiddenScreen.show(window)
      main.navigation.showsInspector = true
      for session in ["checkout-flow", "catalog-search", "atlas-tiles", "storefront-docs", "atlas-import"] {
        main.go(.session("desk:\(session)"))
        try await pause(1_800)
        try await save(window, file("session-\(session)"))
      }
      // The end of a turn with its files, then the steps of its last group.
      main.go(.session("desk:checkout-flow"))
      try await pause(1_500)
      for (words, name) in [("Half-even", "turn"), ("drop-copy", "steps")] {
        guard main.board?.focused?.find(words, backwards: true) == true else { throw Command.Failure(text: "The conversation has no \(words)") }
        try await pause(2_000)
        try await save(window, file("session-\(name)"))
      }
      // The day over the messages, then the next one as it pushes that one out, then code that is broken.
      if let scroll = main.board?.focused.flatMap({ messages($0.view) }), let table = scroll.documentView as? NSTableView {
        try turn(scroll, by: 700)
        try await pause(350)
        try await save(window, file("session-day"))
        func next() -> CGFloat? {
          let line = scroll.contentView.bounds.minY + scroll.contentInsets.top
          return (0..<table.numberOfRows).lazy.filter { row in table.rect(ofRow: row).height == DayRow.height && table.rect(ofRow: row).minY >= line }
            .map { table.rect(ofRow: $0).minY - line }.first { $0 < scroll.bounds.height }
        }
        for _ in 0..<60 where next() == nil {
          try turn(scroll, by: 500)
          try await pause(60)
        }
        if let distance = next() { try turn(scroll, by: Int32(16 - distance)) }
        try await pause(350)
        try await save(window, file("session-days"))
        window.setContentSize(NSSize(width: 1000, height: 800))
        _ = main.board?.focused?.find("roundHalfEven", backwards: true)
        try await pause(1_600)
        try await save(window, file("session-code"))
        window.setContentSize(NSSize(width: 1280, height: 800))
      }
      main.navigation.showsInspector = false
      main.go(.session("desk:checkout-flow"))
      main.open("desk:catalog-search", .right)
      main.open("desk:storefront-docs", .below)
      try await pause(1_800)
      try await save(window, file("panes"))
      window.setContentSize(NSSize(width: 1000, height: 800))
      try await pause(700)
      try await save(window, file("panes-narrow"))
      window.setContentSize(NSSize(width: 1280, height: 800))
      for place in Place.pages {
        main.go(place)
        try await pause(1_200)
        let name: String = place.title.lowercased().replacingOccurrences(of: " ", with: "-")
        try await save(window, file("page-" + name))
      }
      window.close()

      // The whole usage page, taller than a window: a day read under the pointer, tokens, hours, and a narrow one.
      let keys = ["usage.period", "usage.measure", "usage.cut"]
      for (name, width, values, back) in [
        ("whole", 1120.0, ["month", "cost", "model"], 6.0), ("tokens", 1120, ["quarter", "tokens", "machine"], nil),
        ("hours", 1120, ["day", "cost", "day"], nil), ("narrow", 700, ["week", "cost", "model"], nil),
      ] {
        for (key, value) in zip(keys, values) { UserDefaults.standard.set(value, forKey: key) }
        let day = back.map { Calendar.current.startOfDay(for: .now.addingTimeInterval(-$0 * 86_400)) }
        let page = try await alone(UsagePage(fleet: fleet, actions: SessionActions(fleet: fleet), store: UsageStore(), go: { _ in }, pointed: day).frame(width: width, height: width > 800 ? 1420 : 1900))
        try await pause(1_200)
        try await save(page, file("usage-" + name))
      }
      for key in keys { UserDefaults.standard.removeObject(forKey: key) }

      let control = fleet.control
      let ignore: () -> Void = {}
      let ignoreName: (String) -> Void = { _ in }
      let sheets: [(String, AnyView)] = [
        ("new-session", AnyView(NewSessionSheet(launcher: launcher, workspace: "/Users/user/code/storefront", close: ignore, created: ignoreName))),
        ("external", AnyView(ExternalSheet(fleet: fleet, close: ignore, adopted: ignoreName))),
        ("letter", AnyView(LetterSheet(fleet: fleet, close: ignore))),
        ("open", AnyView(OpenSessionSheet(fleet: fleet, title: "Open Session", close: ignore, open: { _, _ in }, beside: false))),
        ("text", AnyView(TextSheet(title: "Logs", text: "10:21 started\n10:22 ready", close: ignore))),
        ("profile", AnyView(NewProfileSheet(control: control, close: { _ in }))),
        ("price", AnyView(HStack(alignment: .top) { ForEach(fleet.accounts.filter { $0.provider != "claude" }) { PlanPriceEditor(account: $0) { _ in } } })),
        ("counting", AnyView(CountingUp(from: 1234.97, to: 1235.24).padding(20))),
        ("rename-profile", AnyView(RenameProfileSheet(control: control, profile: launcher.profiles[0], close: { _ in }))),
      ]
      for (name, view) in sheets { try await save(alone(view), file("sheet-\(name)")) }
    }

    let offline = FleetStore(control: Control(client: StitchClient(transport: StitchUnixSocketTransport(path: "/nonexistent.sock"))))
    offline.start()
    try await pause(500)
    try await save(alone(PanelView(launcher: Launcher(fleet: offline), state: PanelState(), open: { _ in }, chooseAll: {}, quit: {})), output.appending(path: "panel-offline.png"))
    try await scenes(launcher, fleet, to: output)
  }

  @MainActor private static func scenes(_ launcher: Launcher, _ fleet: FleetStore, to output: URL) async throws {
    NSApp.appearance = NSAppearance(named: .darkAqua)
    let state = PanelState()
    state.isOpen = true
    let panel = PanelView(launcher: launcher, state: state, open: { _ in }, chooseAll: {}, quit: {})
    let size = NSHostingView(rootView: panel).fittingSize
    let stage = try Stage(NSSize(width: size.width + 120, height: size.height + 100))
    stage.place(panel, at: CGPoint(x: 60, y: 40), size: size, shadow: true)
    try await stage.photograph(output.appending(path: "panel.png"))
    stage.clear()

    let loading = try Stage(NSSize(width: 900, height: 640))
    let shape = VStack(spacing: 0) {
      ConversationSkeleton()
      ActivityDots().frame(maxWidth: .infinity, alignment: .leading).padding(24)
    }
    loading.place(shape.background(Color(nsColor: .windowBackgroundColor)), at: CGPoint(x: 50, y: 40), size: NSSize(width: 800, height: 560), shadow: true)
    try await pause(700)
    try await loading.photograph(output.appending(path: "loading.png"))
    loading.clear()

    // The models a session in a terminal can be set to.
    guard let terminal = fleet.session("desk:atlas-tiles"), let peer = terminal.live?.identity else { throw Command.Failure(text: "There is no terminal session") }
    let chooser = ModelChooser(conversation: Conversation(fleet: fleet, session: terminal, peer: peer), actions: SessionActions(fleet: fleet), asked: .constant(nil))
    try await save(alone(chooser), output.appending(path: "models.png"))

    let memory = UserDefaults(suiteName: "StitchMux.Snapshots") ?? .standard
    memory.removePersistentDomain(forName: "StitchMux.Snapshots")
    let main = MainWindow(fleet: fleet, notifier: Notifier(), navigation: Navigation(defaults: memory))
    fleet.onChange = { main.follow() }
    let window = main.prepare()
    for (name, picked) in [("list", nil), ("list-chosen", "desk:checkout-flow")] {
      let stage = try Stage(NSSize(width: 1400, height: 880))
      main.go(.sessions)
      stage.place(window, at: CGPoint(x: 50, y: 40), size: NSSize(width: 1300, height: 800))
      try await pause(600)
      main.navigation.picked = picked.map { [$0] } ?? []
      try await pause(1_500)
      try await stage.photograph(output.appending(path: "\(name).png"))
      stage.clear()
    }
    // A release beside the list, its line opened by a press.
    let busy = try Stage(NSSize(width: 1400, height: 880))
    main.navigation.picked = ["desk:checkout-tests"]
    busy.place(window, at: CGPoint(x: 50, y: 40), size: NSSize(width: 1300, height: 800))
    try await pause(1_500)
    try pressFirstLine(of: main.peek?.controller?.view, in: window)
    try await pause(700)
    try await busy.photograph(output.appending(path: "list-release.png"))
    busy.clear()
    let talk = try Stage(NSSize(width: 1400, height: 880))
    main.navigation.picked = []
    main.go(.session("desk:checkout-tests"))
    talk.place(window, at: CGPoint(x: 50, y: 40), size: NSSize(width: 1300, height: 800))
    try await pause(1_500)
    guard main.board?.focused?.find("Which rounding do", backwards: true) == true else { throw Command.Failure(text: "The conversation has no letter") }
    try await pause(600)
    try await talk.photograph(output.appending(path: "conversation.png"))
    talk.clear()
    let light = try Stage(NSSize(width: 1400, height: 880))
    NSApp.appearance = NSAppearance(named: .aqua)
    light.place(window, at: CGPoint(x: 50, y: 40), size: NSSize(width: 1300, height: 800))
    try await pause(900)
    try await light.photograph(output.appending(path: "conversation-light.png"))
    light.clear()
    NSApp.appearance = NSAppearance(named: .darkAqua)
    let typed = try Stage(NSSize(width: 1400, height: 880))
    main.board?.focused?.conversation.draft = "/"
    typed.place(window, at: CGPoint(x: 50, y: 40), size: NSSize(width: 1300, height: 800))
    try await pause(1_500)
    try await typed.photograph(output.appending(path: "commands.png"))
    typed.clear()
    main.board?.focused?.conversation.draft = ""
    let scene = try Stage(NSSize(width: 1400, height: 880))
    main.go(.letters)
    scene.place(window, at: CGPoint(x: 50, y: 40), size: NSSize(width: 1300, height: 800))
    try await pause(1_500)
    try await scene.photograph(output.appending(path: "letters.png"))
    scene.clear()
  }

  /// A view outside the main window, at the size it asks for once its data has come.
  @MainActor static func alone(_ view: some View) async throws -> NSWindow {
    let host = NSHostingView(rootView: view.background(Color(nsColor: .windowBackgroundColor)))
    let window = NSWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    window.setContentSize(host.fittingSize)
    HiddenScreen.show(window)
    try await pause(900)
    window.setContentSize(host.fittingSize)
    return window
  }

  /// Turns the wheel, up for more than zero.
  @MainActor static func turn(_ scroll: NSScrollView, by points: Int32) throws {
    guard let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: points, wheel2: 0, wheel3: 0).flatMap(NSEvent.init(cgEvent:))
    else { throw CocoaError(.featureUnsupported) }
    scroll.scrollWheel(with: wheel)
  }

  /// What the messages of a conversation scroll in.
  @MainActor static func messages(_ view: NSView) -> NSScrollView? {
    (view as? NSTableView)?.enclosingScrollView ?? view.subviews.lazy.compactMap(messages).first
  }

  /// The first line over the composer, by a press where a reader would make it.
  @MainActor static func pressFirstLine(of view: NSView?, in window: NSWindow) throws {
    func composer(_ view: NSView) -> NSView? { view is ComposerField ? view : view.subviews.lazy.compactMap(composer).first }
    var footer = view.flatMap(composer)
    while let above = footer?.superview, above !== view { footer = above }
    guard let footer else { throw Command.Failure(text: "There is nothing over the composer") }
    let place = footer.convert(NSPoint(x: footer.bounds.midX, y: footer.isFlipped ? 25 : footer.bounds.maxY - 25), to: nil)
    for type in [NSEvent.EventType.leftMouseUp, .leftMouseDown] {
      guard let event = NSEvent.mouseEvent(with: type, location: place, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1) else { continue }
      // A button waits for the end of the press by itself, so that is put in line first.
      if type == .leftMouseUp { NSApp.postEvent(event, atStart: false) } else { window.sendEvent(event) }
    }
  }
  private static func pause(_ milliseconds: Int) async throws { try await Task.sleep(for: .milliseconds(milliseconds)) }

  /// The window over a backdrop of its own size. A view that stands alone is closed after.
  @MainActor static func save(_ window: NSWindow, _ url: URL) async throws {
    let stage = try Stage(window.frame.size)
    let level = window.level
    stage.place(window, at: .zero, size: window.frame.size)
    try await stage.photograph(url)
    window.level = level
    if window.styleMask == .borderless { stage.clear() } else { stage.clear(but: window) }
  }
}

/// The counter of the usage page, caught while it turns.
private struct CountingUp: View {
  let from: Double
  let to: Double
  @State private var isCounted = false
  var body: some View {
    Odometer(value: isCounted ? to : from, subject: 0).onAppear { Task { isCounted = true } }
  }
}
