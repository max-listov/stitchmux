import AppKit
import Carbon

/// Two ways out. Quit closes the window and takes the Dock icon away; the app stays in the menu bar
/// and still tells who waits. Quit Completely ends it.
@MainActor
final class Quitting: NSObject {
  private let leave: () -> Void
  private var completely = false

  init(leave: @escaping () -> Void) { self.leave = leave }

  /// Who asks. Only a person's own Quit keeps the menu bar item: logging out, an update and a script
  /// mean the end of the app.
  enum Request: Equatable {
    case menu, event(sender: String?)
    var isPerson: Bool { self == .menu || self == .event(sender: "com.apple.dock") }

    @MainActor static var current: Request {
      guard let event = NSAppleEventManager.shared().currentAppleEvent else { return .menu }
      let pid = event.attributeDescriptor(forKeyword: AEKeyword(keySenderPIDAttr))?.int32Value
      return .event(sender: pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier })
    }
  }

  func reply(to request: Request) -> NSApplication.TerminateReply {
    if completely || !request.isPerson { return .terminateNow }
    leave()
    return .terminateCancel
  }

  @objc func quitCompletely() {
    completely = true
    NSApp.terminate(nil)
  }

  /// The same item in the app menu, the Dock menu and the menu of the menu bar icon.
  func options() -> NSMenuItem {
    let menu = NSMenu(title: "Quit Options")
    let item = menu.addItem(withTitle: "Quit Completely", action: #selector(quitCompletely), keyEquivalent: "q")
    item.keyEquivalentModifierMask = [.command, .option]
    item.target = self
    let options = NSMenuItem(title: menu.title, action: nil, keyEquivalent: "")
    options.submenu = menu
    return options
  }
}
