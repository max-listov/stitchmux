import AppKit
import SwiftUI

/// One conversation of the board. Beside others it says which one it is; alone, the window does.
@MainActor
final class PaneController: NSViewController {
  private let id: String
  private let header: PaneHeader
  private let calls: BoardController.Calls
  private var underHeader: NSLayoutConstraint?
  private var underTop: NSLayoutConstraint?
  private let holder = NSView()
  var content: NSViewController { didSet { if content !== oldValue { replace(oldValue) } } }

  init(id: String, fleet: FleetStore, content: NSViewController, calls: BoardController.Calls) {
    self.id = id
    self.content = content
    self.calls = calls
    header = PaneHeader(id: id, fleet: fleet)
    super.init(nibName: nil, bundle: nil)
    header.focus = { calls.focus(id) }
    header.close = { calls.close(id) }
  }
  required init?(coder: NSCoder) { nil }

  override func loadView() {
    let root = PaneView(id: id) { [calls, id] in calls.drop($0, $1, id) }
    header.translatesAutoresizingMaskIntoConstraints = false
    holder.translatesAutoresizingMaskIntoConstraints = false
    root.addSubview(holder)
    root.addSubview(header)
    underHeader = holder.topAnchor.constraint(equalTo: header.bottomAnchor)
    underTop = holder.topAnchor.constraint(equalTo: root.topAnchor)
    underTop?.isActive = true
    NSLayoutConstraint.activate([
      header.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor),
      header.leadingAnchor.constraint(equalTo: root.leadingAnchor), header.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      header.heightAnchor.constraint(equalToConstant: PaneHeader.height),
      holder.leadingAnchor.constraint(equalTo: root.leadingAnchor), holder.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      holder.bottomAnchor.constraint(equalTo: root.bottomAnchor),
    ])
    view = root
    replace(nil)
  }
  private func replace(_ old: NSViewController?) {
    guard isViewLoaded else { return }
    old?.view.removeFromSuperview()
    old?.removeFromParent()
    addChild(content)
    content.view.frame = holder.bounds
    content.view.autoresizingMask = [.width, .height]
    holder.addSubview(content.view)
  }

  func look(isAlone: Bool, isFocused: Bool) {
    header.isHidden = isAlone
    header.isFocused = isFocused
    // One of the two at a time, and the old one first: together they cannot be satisfied.
    if isAlone {
      underHeader?.isActive = false
      underTop?.isActive = true
    } else {
      underTop?.isActive = false
      underHeader?.isActive = true
    }
  }
}

extension NSPasteboard.PasteboardType {
  /// The address of a session dragged inside the app.
  static let session = NSPasteboard.PasteboardType(PaneDrag.type)
}
enum PaneDrag {
  static let type = "com.stitchmux.desktop.session"
  static func provider(_ id: String) -> NSItemProvider {
    let provider = NSItemProvider()
    provider.registerDataRepresentation(forTypeIdentifier: type, visibility: .ownProcess) { done in
      done(Data(id.utf8), nil)
      return nil
    }
    return provider
  }
}

/// The name of a pane, the place to take it by, and its close button.
final class PaneHeader: NSView, NSDraggingSource {
  static let height: CGFloat = 30
  private let id: String
  private let title: NSHostingView<PaneTitle>
  private let cross = PaneHeader.button("xmark", "Close this pane", "Close this pane (⌘W)")
  private var pressed: NSPoint?
  var focus: () -> Void = {}
  var close: () -> Void = {}
  var isFocused = false {
    didSet {
      guard isFocused != oldValue else { return }
      title.rootView.isFocused = isFocused
      needsDisplay = true
    }
  }

  init(id: String, fleet: FleetStore) {
    self.id = id
    title = PassiveHost(rootView: PaneTitle(fleet: fleet, id: id, isFocused: false))
    super.init(frame: .zero)
    title.sizingOptions = []
    title.safeAreaRegions = []
    cross.target = self
    cross.action = #selector(closePane)
    [title, cross].forEach(addSubview)
  }
  private static func button(_ symbol: String, _ title: String, _ tip: String) -> NSButton {
    let button = NSButton()
    button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)?.withSymbolConfiguration(.init(pointSize: 9.5, weight: .semibold))
    button.isBordered = false
    button.contentTintColor = .secondaryLabelColor
    button.toolTip = tip
    return button
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  override func layout() {
    super.layout()
    cross.frame = NSRect(x: bounds.width - 30, y: 3, width: 24, height: 24)
    title.frame = NSRect(x: 0, y: 0, width: max(0, cross.frame.minX - 2), height: bounds.height)
  }
  override func draw(_ dirtyRect: NSRect) {
    (isFocused ? Palette.accent.withAlphaComponent(0.12) : NSColor.windowBackgroundColor).setFill()
    bounds.fill()
    NSColor.separatorColor.setFill()
    NSRect(x: 0, y: bounds.height - 1, width: bounds.width, height: 1).fill()
  }

  @objc private func closePane() { close() }
  override func mouseDown(with event: NSEvent) {
    pressed = event.locationInWindow
    focus()
  }
  override func mouseUp(with event: NSEvent) { pressed = nil }
  override func mouseDragged(with event: NSEvent) {
    guard let start = pressed, hypot(event.locationInWindow.x - start.x, event.locationInWindow.y - start.y) > 5 else { return }
    pressed = nil
    let value = NSPasteboardItem()
    value.setString(id, forType: .session)
    let item = NSDraggingItem(pasteboardWriter: value)
    let picture = bitmapImageRepForCachingDisplay(in: bounds)
    if let picture { cacheDisplay(in: bounds, to: picture) }
    let image = NSImage(size: bounds.size)
    if let picture { image.addRepresentation(picture) }
    item.setDraggingFrame(bounds, contents: image)
    beginDraggingSession(with: [item], event: event, source: self)
  }
  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    context == .withinApplication ? .move : []
  }
}

/// Shows and never takes the mouse: the header under it does.
final class PassiveHost<Content: View>: NSHostingView<Content> {
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private struct PaneTitle: View {
  let fleet: FleetStore
  let id: String
  var isFocused: Bool
  var body: some View {
    let session = fleet.session(id)
    HStack(spacing: 7) {
      AgentIcon(name: session?.agent, size: 14)
      Text(session?.name ?? id).fontWeight(.semibold).lineLimit(1).truncationMode(.middle).layoutPriority(1)
        .foregroundStyle(isFocused ? .primary : .secondary)
      if let session {
        PresenceDot(presence: session.presence, size: 7)
        ProjectIcon(session, size: 15)
        Text([session.isLocal ? nil : session.machine, session.group].compactMap { $0 }.joined(separator: " · "))
          .foregroundStyle(.tertiary).lineLimit(1).truncationMode(.tail)
      }
      Spacer(minLength: 0)
    }
    .font(.callout).padding(.leading, 12).frame(maxHeight: .infinity)
  }
}

/// Takes a session dropped on it and shows, while it is held, what the drop would do.
final class PaneView: NSView {
  private let id: String
  private let drop: (String, Board.Edge?) -> Void
  private let zone = NSView()

  init(id: String, drop: @escaping (String, Board.Edge?) -> Void) {
    self.id = id
    self.drop = drop
    super.init(frame: NSRect(x: 0, y: 0, width: 600, height: 500))
    registerForDraggedTypes([.session])
    zone.wantsLayer = true
    zone.layer?.cornerRadius = 8
    zone.layer?.borderWidth = 2
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  private func session(_ info: any NSDraggingInfo) -> String? {
    info.draggingPasteboard.data(forType: .session).map { String(decoding: $0, as: UTF8.self) }.flatMap { $0 == id ? nil : $0 }
  }
  private func edge(_ info: any NSDraggingInfo) -> Board.Edge? { Board.edge(at: convert(info.draggingLocation, from: nil), in: bounds.size) }

  override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation { draggingUpdated(sender) }
  override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
    guard session(sender) != nil else { return [] }
    let half = switch edge(sender) {
    case .left: NSRect(x: 0, y: 0, width: bounds.width / 2, height: bounds.height)
    case .right: NSRect(x: bounds.width / 2, y: 0, width: bounds.width / 2, height: bounds.height)
    case .above: NSRect(x: 0, y: 0, width: bounds.width, height: bounds.height / 2)
    case .below: NSRect(x: 0, y: bounds.height / 2, width: bounds.width, height: bounds.height / 2)
    case nil: bounds
    }
    zone.frame = half.insetBy(dx: 5, dy: 5)
    zone.layer?.backgroundColor = Palette.accent.withAlphaComponent(0.18).cgColor
    zone.layer?.borderColor = Palette.accent.withAlphaComponent(0.7).cgColor
    if zone.superview == nil { addSubview(zone) }
    return sender.draggingSourceOperationMask.contains(.move) ? .move : .copy
  }
  override func draggingExited(_ sender: (any NSDraggingInfo)?) { zone.removeFromSuperview() }
  override func draggingEnded(_ sender: any NSDraggingInfo) { zone.removeFromSuperview() }
  override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
    zone.removeFromSuperview()
    guard let session = session(sender) else { return false }
    drop(session, edge(sender))
    return true
  }
}
