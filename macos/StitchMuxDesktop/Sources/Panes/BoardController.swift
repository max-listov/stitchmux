import AppKit

/// The board on screen. A pane that stays keeps its view, its place in the conversation and its
/// selection while others come and go.
@MainActor
final class BoardController: NSViewController {
  /// What a pane asks of the window.
  @MainActor struct Calls {
    var make: (String) -> NSViewController = { _ in NSViewController() }
    var focus: (String) -> Void = { _ in }
    var close: (String) -> Void = { _ in }
    var drop: (_ id: String, _ edge: Board.Edge?, _ target: String) -> Void = { _, _, _ in }
    var resized: (_ column: Int?, _ shares: [Double]) -> Void = { _, _ in }
  }
  private let fleet: FleetStore
  private let calls: Calls
  private let split = PaneSplit()
  private var panes: [String: PaneController] = [:]
  private var board = Board()

  init(fleet: FleetStore, calls: Calls) {
    self.fleet = fleet
    self.calls = calls
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { nil }

  override func loadView() {
    split.isVertical = true
    split.changed = { [calls] in calls.resized(nil, $0) }
    split.frame = NSRect(x: 0, y: 0, width: 800, height: 600)
    view = split
  }

  var focused: ConversationController? { board.focus.flatMap { conversation($0) } }
  func conversation(_ id: String) -> ConversationController? { panes[id]?.content as? ConversationController }

  func show(_ next: Board) {
    loadViewIfNeeded()
    let shown = Set(next.panes)
    for (id, pane) in panes where !shown.contains(id) {
      pane.view.removeFromSuperview()
      pane.removeFromParent()
      panes[id] = nil
    }
    var columns = split.arrangedSubviews.compactMap { $0 as? PaneSplit }
    for (index, column) in next.columns.enumerated() {
      let wanted = column.panes.map { pane($0).view }
      // The column that holds one of the panes stays: a view that moves to another one closes and opens again.
      let known = columns.dropFirst(index).firstIndex { stack in stack.arrangedSubviews.contains { wanted.contains($0) } }
      let stack: PaneSplit
      if let known {
        stack = columns.remove(at: known)
      } else {
        stack = PaneSplit()
      }
      columns.insert(stack, at: index)
      stack.changed = { [calls] in calls.resized(index, $0) }
      stack.arrange(wanted, shares: column.heights)
    }
    split.arrange(Array(columns.prefix(next.columns.count)), shares: next.widths)
    board = next
    let isAlone = shown.count == 1
    for (id, pane) in panes { pane.look(isAlone: isAlone, isFocused: id == next.focus) }
  }

  private func pane(_ id: String) -> PaneController {
    if let known = panes[id] { return known }
    let pane = PaneController(id: id, fleet: fleet, content: calls.make(id), calls: calls)
    addChild(pane)
    panes[id] = pane
    return pane
  }

  /// The fleet changed: a session may have got its conversation, or lost it.
  func fleetChanged() {
    for (id, pane) in panes {
      if let conversation = conversation(id) { conversation.conversation.fleetChanged() }
      else if fleet.session(id)?.peer != nil { pane.content = calls.make(id) }
    }
  }
  func focusComposer() { focused?.focusComposer() }
  /// The pane a view of the window is in.
  func pane(holding view: NSView) -> String? { panes.first { view.isDescendant(of: $0.value.view) }?.key }
  /// Whether one more pane fits beside or under another and can still be read.
  func fits(_ edge: Board.Edge, of target: String) -> Bool {
    guard let column = board.columns.first(where: { $0.panes.contains(target) }) else { return true }
    return switch edge {
    case .left, .right: view.bounds.width / CGFloat(board.columns.count + 1) >= PaneSplit.least.width
    case .above, .below: view.bounds.height / CGFloat(column.panes.count + 1) >= PaneSplit.least.height
    }
  }
}

/// A split view that keeps the shares of its parts while it is resized.
final class PaneSplit: NSSplitView {
  static let least = NSSize(width: 300, height: 220)
  var changed: ([Double]) -> Void = { _ in }
  private var shares: [Double] = []
  private var dragging = false
  /// NSSplitView asks its delegate what it answers to, so it cannot be its own.
  private let keeper = Keeper()

  init() {
    super.init(frame: .zero)
    arrangesAllSubviews = false
    dividerStyle = .thin
    delegate = keeper
  }
  required init?(coder: NSCoder) { nil }

  func arrange(_ views: [NSView], shares: [Double]) {
    let same = views == arrangedSubviews
    if same, shares == self.shares { return }
    self.shares = shares
    if !same {
      for view in arrangedSubviews where !views.contains(view) { view.removeFromSuperview() }
      for (index, view) in views.enumerated() where arrangedSubviews.firstIndex(of: view) != index { insertArrangedSubview(view, at: index) }
    }
    place()
  }

  fileprivate func place() {
    let parts = arrangedSubviews
    guard !parts.isEmpty, parts.count == shares.count else { return }
    let whole = (isVertical ? bounds.width : bounds.height) - dividerThickness * CGFloat(parts.count - 1)
    var start: CGFloat = 0
    for (index, part) in parts.enumerated() {
      let end = index == parts.count - 1 ? whole + dividerThickness * CGFloat(index) : start + max(0, (whole * shares[index]).rounded())
      part.frame = isVertical ? NSRect(x: start, y: 0, width: max(0, end - start), height: bounds.height)
        : NSRect(x: 0, y: start, width: bounds.width, height: max(0, end - start))
      start = end + dividerThickness
    }
    needsDisplay = true
  }

  fileprivate func moved() {
    guard dragging else { return }
    let sizes = arrangedSubviews.map { Double(isVertical ? $0.frame.width : $0.frame.height) }
    let whole = max(1, sizes.reduce(0, +))
    shares = sizes.map { $0 / whole }
  }
  /// The divider is followed until the button is up, inside this call.
  override func mouseDown(with event: NSEvent) {
    let before = shares
    dragging = true
    super.mouseDown(with: event)
    dragging = false
    guard shares != before else { return }
    changed(shares)
  }
}

private final class Keeper: NSObject, NSSplitViewDelegate {
  private static let least = NSSize(width: 240, height: 150)

  func splitView(_ splitView: NSSplitView, resizeSubviewsWithOldSize oldSize: NSSize) { (splitView as? PaneSplit)?.place() }
  func splitView(_ splitView: NSSplitView, constrainMinCoordinate proposed: CGFloat, ofSubviewAt index: Int) -> CGFloat {
    let part = splitView.arrangedSubviews[index].frame
    return splitView.isVertical ? part.minX + Self.least.width : part.minY + Self.least.height
  }
  func splitView(_ splitView: NSSplitView, constrainMaxCoordinate proposed: CGFloat, ofSubviewAt index: Int) -> CGFloat {
    let next = splitView.arrangedSubviews[index + 1].frame
    return splitView.isVertical ? next.maxX - Self.least.width : next.maxY - Self.least.height
  }
  func splitViewDidResizeSubviews(_ notification: Notification) { (notification.object as? PaneSplit)?.moved() }
}
