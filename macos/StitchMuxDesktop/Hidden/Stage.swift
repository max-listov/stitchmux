import AppKit
import SwiftUI

/// A part of the hidden screen with a backdrop, on which live windows are photographed. A window drawn
/// into a file has no glass, shadow or accent color: the first two are made of what is under it, and
/// the last belongs to the active program, which this one only takes itself for.
/// Coordinates start at the top left corner.
@MainActor final class Stage {
  struct Failure: LocalizedError { let text: String; var errorDescription: String? { text } }
  private static let level = NSWindow.Level.screenSaver.rawValue - 40
  /// How long a person may keep a scene covered.
  private static let patience = Duration.seconds(60)
  let size: NSSize
  /// In the middle of the hidden screen, wherever that is now.
  private var area: NSRect {
    let room = HiddenScreen.screen.frame
    return NSRect(origin: NSPoint(x: (room.midX - size.width / 2).rounded(), y: (room.midY - size.height / 2).rounded()), size: size)
  }
  private var windows: [NSWindow] = []

  init(_ size: NSSize) throws {
    let room = HiddenScreen.screen.frame
    guard size.width <= room.width, size.height <= room.height else { throw Failure(text: "The scene is larger than the screen") }
    self.size = size
    place(Backdrop(), at: .zero, size: size)
  }

  /// The view at the size it asks for, or at the one given.
  @discardableResult
  func place(_ view: some View, at point: CGPoint, size: NSSize? = nil, shadow: Bool = false) -> NSWindow {
    let host = NSHostingView(rootView: view)
    let window = KeyWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
    window.isOpaque = false
    window.backgroundColor = .clear
    window.hasShadow = shadow
    window.isReleasedWhenClosed = false
    window.contentView = host
    place(window, at: point, size: size ?? host.fittingSize)
    return window
  }

  func place(_ window: NSWindow, at point: CGPoint, size: NSSize) {
    // A level each: an activated window comes to the front of its own.
    window.level = NSWindow.Level(Self.level + windows.count)
    window.collectionBehavior.formUnion([.canJoinAllSpaces, .stationary, .fullScreenAuxiliary])
    window.setFrame(NSRect(x: area.minX + point.x, y: area.maxY - point.y - size.height, width: size.width, height: size.height), display: true)
    window.orderFrontRegardless()
    windows.append(window)
  }

  /// The one that has the keyboard is the last one placed, or the one named here.
  func photograph(_ file: URL, key: NSWindow? = nil) async throws {
    guard !windows.isEmpty, windows.allSatisfy(\.isVisible) else { throw Failure(text: "The scene is not on the screen") }
    // A person who switches desktops or opens Mission Control has the Dock draw over every display for a
    // moment, and the screen itself may move. What was taken meanwhile is taken again.
    let end = ContinuousClock.now + Self.patience
    var reason = ""
    repeat {
      // While the program is starting, AppKit makes it inactive again.
      Self.lookActive()
      (key ?? windows.last)?.makeKey()
      try await Task.sleep(for: .milliseconds(700))
      let changes = HiddenScreen.changes
      if !NSApp.isActive { reason = "The scene does not look active" }
      else if let name = covering { reason = "\(name) covers the scene" }
      else {
        try await capture(to: file)
        let picture = NSBitmapImageRep(data: try Data(contentsOf: file))
        let scale = HiddenScreen.screen.backingScaleFactor
        let isWhole = picture?.pixelsWide == Int(size.width * scale) && picture?.pixelsHigh == Int(size.height * scale)
        if isWhole, changes == HiddenScreen.changes, covering == nil { return }
        reason = isWhole ? "The screens keep changing" : "The picture is not of the whole scene"
      }
    } while ContinuousClock.now < end
    try? FileManager.default.removeItem(at: file)
    throw Failure(text: reason)
  }

  private func capture(to file: URL) async throws {
    // The window server counts from the top of the first screen.
    let scene = [area.minX, NSScreen.screens[0].frame.maxY - area.maxY, area.width, area.height].map { String(Int($0)) }
    let capture = Process()
    capture.executableURL = URL(filePath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-t", "png", "-R\(scene.joined(separator: ","))", file.path]
    try capture.run()
    while capture.isRunning { try await Task.sleep(for: .milliseconds(20)) }
    guard capture.terminationStatus == 0 else { throw Failure(text: "The screen was not photographed") }
  }

  func clear(but kept: NSWindow? = nil) {
    for window in windows where window !== kept { window.orderOut(nil) }
    windows = []
  }

  /// Tells this program alone that it is the active one. For macOS the program of the person is, and
  /// what they type goes on going there.
  private static func lookActive() {
    guard !NSApp.isActive, let event = NSEvent.otherEvent(
      with: .appKitDefined, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
      subtype: NSEvent.EventSubtype.applicationActivated.rawValue, data1: 0, data2: 0) else { return }
    NSApp.sendEvent(event)
  }

  /// A window of another program over the scene would be in the picture. One as large as the screen
  /// is a transparent layer.
  private var covering: String? {
    let scene = CGRect(x: area.minX, y: NSScreen.screens[0].frame.maxY - area.maxY, width: area.width, height: area.height)
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    return windows.lazy.compactMap { window -> String? in
      guard let layer = window[kCGWindowLayer as String] as? Int, layer >= Self.level,
            window[kCGWindowOwnerPID as String] as? Int32 != getpid(), let owner = window[kCGWindowOwnerName as String] as? String,
            owner != "Window Server", window[kCGWindowAlpha as String] as? Double ?? 1 > 0,
            let bounds = window[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds)
      else { return nil }
      return frame.intersects(scene) && frame.width < HiddenScreen.screen.frame.width ? owner : nil
    }.first
  }

  /// Not a panel: one that does not activate its program takes the keyboard from the one that is.
  private final class KeyWindow: NSWindow {
    override var canBecomeKey: Bool { true }
  }
}
