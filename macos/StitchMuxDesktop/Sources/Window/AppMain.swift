import AppKit
import Carbon
import ServiceManagement

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
  private let fleet = FleetStore()
  private let notifier = Notifier()
  private lazy var window = MainWindow(fleet: fleet, notifier: notifier)
  private lazy var quitting = Quitting(leave: { [weak self] in self?.window.close() })
  private var status: StatusBar?

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.mainMenu = window.menu(quitOptions: quitting.options())
    status = StatusBar(launcher: window.actions.launcher, open: { [weak self] in self?.window.show($0) }, chooseAll: { [weak self] in self?.window.newSession() },
                       hasWindow: { [weak self] in self?.window.window != nil }, quitItems: { [weak self] in self?.quitItems() ?? [] })
    notifier.start(open: { [weak self] in self?.window.show(.session($0)) })
    fleet.onChange = { [weak self] in
      guard let self else { return }
      status?.update()
      window.follow()
      notifier.follow(fleet)
    }
    fleet.start()
    if CommandLine.arguments.contains("--updated") { window.restore() }
    else if !Self.startedAtLogin, !CommandLine.arguments.contains("--menu-only") { window.show() }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    window.show()
    return true
  }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { quitting.reply(to: .current) }
  func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
    let menu = NSMenu()
    menu.addItem(quitting.options())
    return menu
  }
  /// Without a window there is nothing for the plain Quit to close.
  private func quitItems() -> [NSMenuItem] {
    let quit = NSMenuItem(title: "Quit \(AppIdentity.name)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    return (window.window == nil ? [] : [quit]) + [quitting.options()]
  }
  func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

  private static var startedAtLogin: Bool {
    NSAppleEventManager.shared().currentAppleEvent?
      .paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == keyAELaunchedAsLogInItem
  }
}

/// Whether macOS opens the app when the person signs in. The system keeps the answer.
@MainActor
enum LoginItem {
  static var isOn: Bool { SMAppService.mainApp.status == .enabled }
  static func set(_ on: Bool) throws {
    if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
  }
}

#if !CHECKS
@main
enum AppMain {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = AppDelegate()
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}
#endif
