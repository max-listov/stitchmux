import AppKit

/// A custom panel belongs to the status item's tracking session. Only the fallback
/// installs a left-click action or draws a pressed state itself.
@MainActor
final class MenuPanelSession: NSObject {
  private let item: NSStatusItem
  private let panel: MenuPanelController
  private let visibility: (Bool) -> Void
  private let contextMenu: () -> NSMenu?
  private var localMonitor: Any?
  private var globalMonitor: Any?
  private let contextView = StatusContextView()
  var toolTip: String? {
    didSet { refreshButton() }
  }

  init(item: NSStatusItem, panel: MenuPanelController, visibility: @escaping (Bool) -> Void,
       contextMenu: @escaping () -> NSMenu?) {
    self.item = item
    self.panel = panel
    self.visibility = visibility
    self.contextMenu = contextMenu
    super.init()
    guard let button = item.button else { return }
    contextView.frame = button.bounds
    contextView.autoresizingMask = [.width, .height]
    contextView.open = { [weak self] in self?.showContextMenu() }
    button.addSubview(contextView)
    if #available(macOS 27.0, *) {
      item.expandedInterfaceDelegate = self
    } else {
      button.target = self
      button.action = #selector(toggleLegacy)
      button.sendAction(on: .leftMouseDown)
    }
  }

  func shutdown() {
    dismiss()
    hidePanel()
    contextView.removeFromSuperview()
    if #available(macOS 27.0, *) {
      item.expandedInterfaceDelegate = nil
    } else {
      item.button?.target = nil
      item.button?.action = nil
    }
  }

  /// App actions, Escape and clicks in a different window end the same session as a second click.
  func dismiss() {
    if #available(macOS 27.0, *), let session = item.expandedInterfaceSession {
      session.cancel()
    } else {
      hidePanel()
    }
  }

  private func begin() {
    guard !panel.isShown else { return }
    let openedAt = ProcessInfo.processInfo.systemUptime
    guard let button = item.button, let window = button.window else { dismiss(); return }
    let anchor = window.convertToScreen(button.convert(button.bounds, to: nil))
    guard let screen = window.screen ?? NSScreen.main else { dismiss(); return }
    panel.show(anchor: anchor, visibleFrame: screen.visibleFrame)
    refreshButton()
    visibility(true)
    observeDismissal(openedAt: openedAt)
  }

  private func hidePanel() {
    if let localMonitor { NSEvent.removeMonitor(localMonitor); self.localMonitor = nil }
    if let globalMonitor { NSEvent.removeMonitor(globalMonitor); self.globalMonitor = nil }
    NotificationCenter.default.removeObserver(self, name: NSApplication.didResignActiveNotification, object: NSApp)
    guard panel.isShown else { return }
    panel.close()
    visibility(false)
    refreshButton()
  }

  @objc private func toggleLegacy() {
    if panel.isShown { hidePanel() } else { begin() }
    // The button resets its own highlight at the end of tracking.
    DispatchQueue.main.async { [weak self] in self?.refreshButton() }
  }

  private func refreshButton() {
    // A hovered status item would otherwise cover the panel header after a refresh.
    let tip = panel.isShown ? nil : toolTip
    if item.button?.toolTip != tip { item.button?.toolTip = tip }
    if #available(macOS 27.0, *) { return }
    item.button?.highlight(panel.isShown)
  }

  private func observeDismissal(openedAt: TimeInterval) {
    let clicks: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
    localMonitor = NSEvent.addLocalMonitorForEvents(matching: clicks.union(.keyDown)) { [weak self] event in
      guard let self else { return event }
      return self.handle(event)
    }
    NotificationCenter.default.addObserver(self, selector: #selector(dismissUnlessOverButton),
      name: NSApplication.didResignActiveNotification, object: NSApp)
    // The system menu bar may deliver a second press only as a global mouse-down.
    // Ignore the opening press even if it is delivered after the delegate callback.
    globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: clicks) { [weak self] event in
      guard event.timestamp > openedAt else { return }
      MainActor.assumeIsolated {
        if #available(macOS 27.0, *), !StatusContextView.handles(event.type, modifiers: event.modifierFlags) {
          self?.dismiss()
        } else {
          self?.dismissUnlessOverButton()
        }
      }
    }
  }

  @objc private func dismissUnlessOverButton() {
    if let button = item.button, let window = button.window,
       window.convertToScreen(button.convert(button.bounds, to: nil)).contains(NSEvent.mouseLocation) { return }
    dismiss()
  }

  private func handle(_ event: NSEvent) -> NSEvent? {
    if event.type == .keyDown {
      guard event.keyCode == 53 else { return event }
      dismiss()
      return nil
    }
    if Self.isOutside(event.window, panel: panel.window, button: item.button?.window) { dismiss() }
    return event
  }

  static func isOutside(_ window: NSWindow?, panel: NSWindow, button: NSWindow?) -> Bool {
    guard let window, window !== button else { return false }
    var ancestor: NSWindow? = window
    while let current = ancestor {
      if current === panel { return false }
      ancestor = current.parent
    }
    return true
  }

  private func showContextMenu() {
    // Keep keyboard routing until menu tracking ends. Cancelling the session
    // before popUp would send Escape to the previously focused application.
    hidePanel()
    defer { dismiss() }
    guard let button = item.button, let menu = contextMenu() else { return }
    let point = NSPoint(x: button.bounds.minX, y: button.isFlipped ? button.bounds.maxY : button.bounds.minY)
    menu.popUp(positioning: nil, at: point, in: button)
  }
}

@available(macOS 27.0, *)
extension MenuPanelSession: @MainActor NSStatusItemExpandedInterfaceDelegate {
  func statusItem(_ statusItem: NSStatusItem, didBegin session: NSStatusItemExpandedInterfaceSession) {
    begin()
  }

  func statusItemDidEndExpandedInterfaceSession(_ statusItem: NSStatusItem, animated: Bool) {
    hidePanel()
  }
}

/// The standard button keeps normal clicks, keyboard navigation and Command-drag.
final class StatusContextView: NSView {
  var open: (() -> Void)?

  static func handles(_ type: NSEvent.EventType, modifiers: NSEvent.ModifierFlags) -> Bool {
    type == .rightMouseDown || (type == .leftMouseDown && modifiers.contains(.control))
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard let event = NSApp.currentEvent, Self.handles(event.type, modifiers: event.modifierFlags),
          frame.contains(point) else { return nil }
    return self
  }

  override func rightMouseDown(with event: NSEvent) { open?() }
  override func mouseDown(with event: NSEvent) { open?() }
}
