import AppKit

/// The conversation of the session chosen in the list, at its right: the list stays, and a word can be
/// said without leaving it. The title bar over it says whose it is (`ListToolbar`).
@MainActor
final class Peek {
  let item: NSSplitViewItem
  private let holder = ContentController()
  private let fleet: FleetStore
  private let calls: BoardController.Calls
  private let expand: (String) -> Void
  private var pane: PaneController?
  private(set) var id: String?
  private var secondClick: Any?

  init(fleet: FleetStore, calls: BoardController.Calls, expand: @escaping (String) -> Void) {
    self.fleet = fleet
    self.calls = calls
    self.expand = expand
    item = NSSplitViewItem(viewController: holder)
    item.minimumThickness = 380
    item.canCollapse = true
    item.collapseBehavior = .preferResizingSiblingsWithFixedSplitView
    // The window gives its room to the list first, and takes it from there first.
    item.holdingPriority = .init(251)
    item.isCollapsed = true
  }

  var controller: ConversationController? { pane?.content as? ConversationController }

  func show(_ next: String?, animated: Bool) {
    guard next != id else { return settle() }
    let wasOpen = id != nil
    id = next
    if let next {
      let pane = PaneController(id: next, fleet: fleet, content: calls.make(next), calls: calls)
      self.pane = pane
      holder.show(.session(next), pane)
      pane.look(isAlone: true, isFocused: false)
      if !wasOpen, animated { heedSecondClick(on: next) }
    }
    if wasOpen, next != nil { return }
    guard animated else {
      item.isCollapsed = next == nil
      return clear()
    }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.24
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      item.animator().isCollapsed = next == nil
    } completionHandler: { [weak self] in
      Task { @MainActor in self?.clear() }
    }
  }
  func showWhole() { id.map(expand) }

  /// AppKit brings the columns back as they were left once the window is laid out, this one too, and
  /// there is nobody in it yet.
  func settle() {
    if id == nil, !item.isCollapsed { item.isCollapsed = true }
  }
  /// What is closed follows nothing.
  private func clear() {
    guard id == nil else { return }
    holder.clear()
    pane = nil
  }

  /// The session got a conversation, or its conversation has something new.
  func fleetChanged() {
    guard let id, let pane else { return }
    if let controller { controller.conversation.fleetChanged() } else if fleet.session(id)?.peer != nil { pane.content = calls.make(id) }
  }

  /// A double click opens the session whole. Its second half may fall on the pane that the first one
  /// brought under the pointer.
  private func heedSecondClick(on id: String) {
    let stop = { [weak self] in
      self?.secondClick.map(NSEvent.removeMonitor)
      self?.secondClick = nil
    }
    stop()
    secondClick = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
      stop()
      guard event.clickCount == 2, let self, self.id == id, event.window === holder.view.window else { return event }
      expand(id)
      return nil
    }
    Task {
      try? await Task.sleep(for: .seconds(NSEvent.doubleClickInterval))
      stop()
    }
  }
}
