import AppKit
import SwiftUI

private struct Plain: View {
  var label = "none"
  @State private var isOpen = false
  var body: some View {
    let column = VStack(alignment: .leading, spacing: 0) {
      Button { isOpen.toggle() } label: { Text("Press these words").frame(maxWidth: .infinity, alignment: .leading).frame(height: 34).contentShape(.rect) }.buttonStyle(.plain)
      if isOpen { Color.red.frame(height: 100) }
    }
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    if #available(macOS 26, *) {
      switch label {
      case "glass": column.glassEffect(.regular, in: shape)
      case "tinted": column.glassEffect(.regular.tint(nil), in: shape)
      case "behind": column.background { Color.clear.glassEffect(.regular, in: shape) }
      case "container": GlassEffectContainer { column.glassEffect(.regular, in: shape) }
      case "interactive": column.glassEffect(.regular.interactive(), in: shape)
      case "clock": TimelineView(.periodic(from: .now, by: 1)) { _ in column }
      case "clock and glass": TimelineView(.periodic(from: .now, by: 1)) { _ in column }.glassEffect(.regular, in: shape)
      default: column
      }
    } else { column }
  }
}

extension Checks {
  @MainActor private static func tree(_ view: NSView, _ depth: Int = 0) {
    say(String(repeating: "  ", count: depth) + "\(type(of: view)) \(view.frame) first=\(view.acceptsFirstMouse(for: nil)) hidden=\(view.isHidden)")
    for child in view.subviews { tree(child, depth + 1) }
  }
  @MainActor private static func real(_ place: NSPoint, in window: NSWindow) async {
    let there = window.convertPoint(toScreen: place)
    let point = CGPoint(x: there.x, y: NSScreen.screens[0].frame.maxY - there.y)
    for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
      CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
      try? await Task.sleep(for: .milliseconds(80))
    }
  }
  @MainActor private static func shot(_ window: NSWindow, _ name: String) {
    guard let folder = ProcessInfo.processInfo.environment["LAB_OUT"] else { return }
    let take = Process()
    take.executableURL = URL(filePath: "/usr/sbin/screencapture")
    take.arguments = ["-x", "-o", "-l\(window.windowNumber)", "\(folder)/\(name).png"]
    try? take.run(); take.waitUntilExit()
  }
  @MainActor private static func attempt(_ name: String, _ view: some View, key: Bool, showsTree: Bool = false) async {
    let host = NSHostingView(rootView: view.frame(width: 340))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 340, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let root = NSView(frame: NSRect(x: 0, y: 0, width: 340, height: 700))
    window.contentView = root
    host.translatesAutoresizingMaskIntoConstraints = false
    root.addSubview(host)
    NSLayoutConstraint.activate([host.leadingAnchor.constraint(equalTo: root.leadingAnchor), host.bottomAnchor.constraint(equalTo: root.bottomAnchor)])
    HiddenScreen.show(window)
    if key { NSApp.activate(ignoringOtherApps: true); window.makeKeyAndOrderFront(nil) }
    try? await Task.sleep(for: .milliseconds(900))
    func place() -> NSPoint { NSPoint(x: 90, y: root.convert(host.bounds, from: host).maxY - 17) }
    let closed = host.frame.height
    let hit = root.superview?.hitTest(place())
    if showsTree { tree(root); shot(window, "\(name)-closed") }
    let words = "\(name): key=\(window.isKeyWindow) active=\(NSApp.isActive) hit=\(hit.map { "\(type(of: $0)) first=\($0.acceptsFirstMouse(for: nil))" } ?? "nothing")"
    click(place(), in: window)
    try? await Task.sleep(for: .milliseconds(1200))
    let pressed = host.frame.height
    if showsTree { shot(window, "\(name)-pressed") }
    await real(place(), in: window)
    try? await Task.sleep(for: .milliseconds(1200))
    let really = host.frame.height
    if showsTree { shot(window, "\(name)-really") }
    await real(place(), in: window)
    try? await Task.sleep(for: .milliseconds(1200))
    say("\(words): closed \(closed), after an event \(pressed), after the mouse \(really), once more \(host.frame.height)")
    window.close()
  }
  @MainActor static func probe() async throws {
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives for what goes on") { fleet.loaded && !fleet.sessions.isEmpty }
    guard let work = fleet.sessions.first(where: { $0.name == "checkout-tests" })?.ongoing else { return expect(false, "it goes on") }
    say("screen \(NSScreen.main?.frame ?? .zero)")
    for key in [false, true] {
      for label in ["none", "glass", "tinted", "behind", "container", "interactive", "clock", "clock and glass"] { await attempt(label, Plain(label: label), key: key) }
      await attempt("strip\(key ? "-key" : "")", OngoingStrip(work: work, room: 1000), key: key, showsTree: true)
    }
  }
}
