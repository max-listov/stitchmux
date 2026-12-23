import AppKit
import Observation

@MainActor @Observable
final class PanelState {
  var isOpen = false
  /// The page for a new session is on top.
  var isLaunching = false
  /// Whether the app has a window for Quit to close.
  var hasWindow = false
  /// How the sessions of the panel are arranged. It stays as the person left it.
  var grouping: Grouping { didSet { defaults.set(grouping.rawValue, forKey: "panelGrouping") } }
  @ObservationIgnored private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    grouping = defaults.string(forKey: "panelGrouping").flatMap(Grouping.init) ?? .project
  }
}

/// The menu bar item. A number appears beside it when sessions wait for a person.
@MainActor
final class StatusBar: NSObject {
  private let fleet: FleetStore
  private let open: (Place?) -> Void
  private let chooseAll: () -> Void
  private let quitItems: () -> [NSMenuItem]
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private let state = PanelState()
  private var session: MenuPanelSession?

  init(launcher: Launcher, open: @escaping (Place?) -> Void, chooseAll: @escaping () -> Void,
       hasWindow: @escaping () -> Bool, quitItems: @escaping () -> [NSMenuItem]) {
    fleet = launcher.fleet
    self.open = open
    self.quitItems = quitItems
    self.chooseAll = chooseAll
    super.init()
    item.button?.image = AppIdentity.menuIcon()
    item.button?.imagePosition = .imageLeading
    item.button?.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
    let view = PanelView(launcher: launcher, state: state, open: { [weak self] place in
      self?.session?.dismiss()
      self?.open(place)
    }, chooseAll: { [weak self] in
      self?.session?.dismiss()
      chooseAll()
    }, quit: { [weak self] in
      self?.session?.dismiss()
      NSApp.terminate(nil)
    })
    session = MenuPanelSession(
      item: item, panel: MenuPanelController(rootView: view),
      visibility: { [state, fleet] shown in
        state.isOpen = shown
        state.isLaunching = false
        state.hasWindow = hasWindow()
        if shown { fleet.appear() } else { fleet.disappear() }
      },
      contextMenu: { [weak self] in self?.menu() })
    update()
  }

  func update() {
    let waiting = fleet.attention.count
    let title = [AppIdentity.isDevelopment ? "DEV" : nil, waiting > 0 ? "\(waiting)" : nil].compactMap { $0 }.joined(separator: " ")
    if item.button?.title != title { item.button?.title = title }
    let alpha: CGFloat = fleet.problem == nil ? 1 : 0.45
    if item.button?.alphaValue != alpha { item.button?.alphaValue = alpha }
    let detail = fleet.problem != nil ? "not connected" : waiting > 0 ? Amount.count(waiting, "session waits for you", "sessions wait for you")
      : "\(fleet.working.count) working"
    let tip = "\(AppIdentity.name) — \(detail)"
    if session?.toolTip != tip { session?.toolTip = tip }
    item.button?.setAccessibilityLabel(tip)
  }

  private func menu() -> NSMenu {
    let menu = NSMenu()
    menu.addItem(ClosureItem("Open \(AppIdentity.name)") { [open] in open(nil) })
    menu.addItem(ClosureItem("New Session…", chooseAll))
    menu.addItem(.separator())
    quitItems().forEach(menu.addItem)
    return menu
  }
}
