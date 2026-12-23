import AppKit

/// The display that no person sees, for the programs that open real windows without anybody at them:
/// the checks and the pictures. `scripts/hidden-screen` adds it before they start and takes it away
/// after. The screens and the keyboard of whoever sits at this Mac stay theirs.
@MainActor enum HiddenScreen {
  /// Found anew each time: when a monitor is plugged in or taken away, it moves.
  static var screen: NSScreen {
    let given = ProcessInfo.processInfo.environment["HIDDEN_SCREEN"]
    if given == "none", let main = NSScreen.main { return main }
    let key = NSDeviceDescriptionKey("NSScreenNumber")
    if let screen = NSScreen.screens.first(where: { ($0.deviceDescription[key] as? NSNumber)?.stringValue == given }) { return screen }
    stop("There is no hidden screen, and windows are not opened on another one")
  }

  private static func stop(_ reason: String) -> Never {
    FileHandle.standardError.write(Data("\(reason)\n".utf8))
    exit(3)
  }

  /// From here on a window that is not on the hidden screen ends the program: before it is shown, or
  /// as soon as it has moved.
  static func guardWindows() {
    guard screen != NSScreen.screens.first else { return widen() }
    // `focus.m` is in this process, or a menu it opens would take the keyboard.
    guard dlsym(UnsafeMutableRawPointer(bitPattern: -2), "hidden_screen_leaves_focus") != nil else { stop("This program could take the focus") }
    let ways = [#selector(NSWindow.orderFront), #selector(NSWindow.orderFrontRegardless), #selector(NSWindow.makeKeyAndOrderFront), #selector(NSWindow.order(_:relativeTo:))]
    for way in ways { check(before: way) }
    // Core Animation sends the drawings of a turn of the run loop out as number 2 000 000.
    let watch = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 1_999_000) { _, _ in
      MainActor.assumeIsolated {
        follow()
        for window in NSApp.windows where window.isVisible && window.alphaValue > 0 { check(window) }
      }
    }
    CFRunLoopAddObserver(CFRunLoopGetMain(), watch, .commonModes)
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { _ in
      MainActor.assumeIsolated { changes += 1 }
    }
  }

  /// A machine of the CI starts with a screen of 1024 points, and macOS makes a window narrower that is wider than it.
  /// The mode goes back by itself when the program ends.
  private static func widen() {
    guard screen.frame.width < 1_280 else { return }
    let modes = CGDisplayCopyAllDisplayModes(CGMainDisplayID(), nil) as? [CGDisplayMode] ?? []
    let largest = modes.filter { $0.isUsableForDesktopGUI() }.max { $0.width * $0.height < $1.width * $1.height }
    if let largest { CGDisplaySetDisplayMode(CGMainDisplayID(), largest, nil) }
  }

  /// How many times the screen has moved or the person has changed desktops since the start.
  private(set) static var changes = 0
  private static var known = NSRect.zero
  private static var places: [ObjectIdentifier: NSPoint] = [:]
  /// The windows go where the screen goes, each to its place on it.
  private static func follow() {
    let frame = screen.frame
    let windows = NSApp.windows.filter(\.isVisible)
    if frame != known, known != .zero {
      changes += 1
      for window in windows {
        guard let place = places[ObjectIdentifier(window)] else { continue }
        window.setFrameOrigin(NSPoint(x: frame.minX + place.x, y: frame.minY + place.y))
      }
    }
    known = frame
    places = Dictionary(windows.map { (ObjectIdentifier($0), NSPoint(x: $0.frame.minX - frame.minX, y: $0.frame.minY - frame.minY)) }, uniquingKeysWith: { $1 })
  }

  private static func check(_ window: NSWindow) {
    let frame = window.frame
    guard !screen.frame.intersects(frame) || NSScreen.screens.contains(where: { $0 != screen && $0.frame.intersects(frame) }) else { return }
    window.orderOut(nil)
    stop("A window is not on the hidden screen: \(type(of: window)) “\(window.title)” at \(frame)")
  }

  private static func check(before way: Selector) {
    guard let method = class_getInstanceMethod(NSWindow.self, way) else { stop("A window has no \(way)") }
    let original = method_getImplementation(method)
    typealias One = @convention(c) (NSWindow, Selector, Int) -> Void
    typealias Two = @convention(c) (NSWindow, Selector, Int, Int) -> Void
    if way == #selector(NSWindow.order(_:relativeTo:)) {
      let checked: @convention(block) (NSWindow, Int, Int) -> Void = { window, place, other in
        if place != NSWindow.OrderingMode.out.rawValue { check(window) }
        unsafeBitCast(original, to: Two.self)(window, way, place, other)
      }
      method_setImplementation(method, imp_implementationWithBlock(checked))
    } else {
      let checked: @convention(block) (NSWindow, Int) -> Void = { window, sender in
        check(window)
        unsafeBitCast(original, to: One.self)(window, way, sender)
      }
      method_setImplementation(method, imp_implementationWithBlock(checked))
    }
  }

  /// Shows the window in the middle, whatever desktop or full screen program the person is in.
  static func show(_ window: NSWindow) {
    window.collectionBehavior.formUnion([.canJoinAllSpaces, .stationary, .fullScreenAuxiliary])
    let room = screen.frame
    window.setFrameOrigin(NSPoint(x: (room.midX - window.frame.width / 2).rounded(), y: (room.midY - window.frame.height / 2).rounded()))
    window.orderFrontRegardless()
  }
}
