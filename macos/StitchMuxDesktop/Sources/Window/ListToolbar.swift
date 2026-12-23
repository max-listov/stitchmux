import AppKit
import SwiftUI

/// The title bar of the list. Over the list: what can be done to the sessions chosen in it, only the
/// actions that make sense for at least one of them. Over the conversation open at its right: whose
/// it is, a button that shows it whole and one that closes it, so that it has no bar of its own.
@MainActor
final class ListToolbar: NSObject {
  static let offered: [SessionAction] = [.wake, .start, .sleep, .restart, .stop]
  private static let prefix = "list."
  /// Keeps the buttons over the list while a conversation is open at its right.
  private static let edge = NSToolbarItem.Identifier("list-edge")
  private static let name = NSToolbarItem.Identifier("list-peek-name")
  private static let whole = NSToolbarItem.Identifier("list-peek-whole")
  private static let close = NSToolbarItem.Identifier("list-peek-close")
  private let actions: SessionActions
  private let split: NSSplitView
  private let peek: Peek
  private let closePeek: () -> Void
  private let title: PeekTitle
  private var chosen: [Session] = []

  init(actions: SessionActions, split: NSSplitView, fleet: FleetStore, peek: Peek, closePeek: @escaping () -> Void) {
    self.actions = actions
    self.split = split
    self.peek = peek
    self.closePeek = closePeek
    title = PeekTitle(fleet: fleet)
    super.init()
    NotificationCenter.default.addObserver(self, selector: #selector(fit), name: NSSplitView.didResizeSubviewsNotification, object: split)
  }

  /// `more` is the menu of everything else, offered for one session.
  func show(_ chosen: [Session], more: NSToolbarItem.Identifier, in toolbar: NSToolbar) {
    self.chosen = chosen
    var wanted = Self.offered.filter { action in chosen.contains { action.applies(to: $0) } }
      .map { NSToolbarItem.Identifier(Self.prefix + $0.rawValue) }
    if chosen.count == 1 { wanted.append(more) }
    if let id = peek.id {
      title.id = id
      wanted += [Self.edge, Self.name, .flexibleSpace, Self.whole, Self.close]
      fit()
    }
    // Everything from the first of them on is put here.
    let now = toolbar.items.map(\.itemIdentifier)
    let start = now.firstIndex { $0 == more || $0 == Self.edge || $0.rawValue.hasPrefix(Self.prefix) } ?? now.count
    if Array(now[start...]) == wanted { return }
    for index in (start..<now.count).reversed() { toolbar.removeItem(at: index) }
    for id in wanted { toolbar.insertItem(withItemIdentifier: id, at: toolbar.items.count) }
  }

  /// The name has what its buttons leave of the column.
  @objc private func fit() {
    let width = peek.item.viewController.view.frame.width
    if width > 0 { title.width = max(120, width - 132) }
  }

  func item(_ id: NSToolbarItem.Identifier) -> NSToolbarItem? {
    switch id {
    case Self.edge: return NSTrackingSeparatorToolbarItem(identifier: id, splitView: split, dividerIndex: 1)
    case Self.name:
      let item = NSToolbarItem(itemIdentifier: id)
      item.view = PassiveHost(rootView: PeekName(title: title))
      item.label = "Session"
      item.isBordered = false
      return item
    case Self.whole: return button(id, "Show Whole", "arrow.up.left.and.arrow.down.right", "Show the session whole (double click)", #selector(showWhole))
    case Self.close: return button(id, "Close", "xmark", "Close the conversation", #selector(closeConversation))
    default: break
    }
    guard id.rawValue.hasPrefix(Self.prefix), let action = SessionAction(rawValue: String(id.rawValue.dropFirst(Self.prefix.count))) else { return nil }
    let item = NSToolbarItem(itemIdentifier: id)
    let button = NSButton(title: action.title, target: self, action: #selector(press(_:)))
    button.image = NSImage(systemSymbolName: action.symbol, accessibilityDescription: nil)
    button.imagePosition = .imageLeading
    button.bezelStyle = .toolbar
    button.identifier = .init(action.rawValue)
    item.view = button
    item.label = action.title
    // Where the title bar is too narrow, the button is in its menu.
    let entry = NSMenuItem(title: action.title, action: #selector(choose(_:)), keyEquivalent: "")
    entry.target = self
    entry.representedObject = action.rawValue
    item.menuFormRepresentation = entry
    return item
  }

  private func button(_ id: NSToolbarItem.Identifier, _ title: String, _ symbol: String, _ tip: String, _ action: Selector) -> NSToolbarItem {
    let item = NSToolbarItem(itemIdentifier: id)
    item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
    item.label = title
    item.toolTip = tip
    item.target = self
    item.action = action
    item.visibilityPriority = .high
    return item
  }
  @objc private func showWhole() { peek.showWhole() }
  @objc private func closeConversation() { closePeek() }
  @objc private func press(_ sender: NSButton) { run(sender.identifier?.rawValue) }
  @objc private func choose(_ sender: NSMenuItem) { run(sender.representedObject as? String) }
  private func run(_ name: String?) {
    guard let action = name.flatMap(SessionAction.init) else { return }
    actions.run(action, on: chosen)
  }
}

/// Whose conversation is open beside the list.
@MainActor @Observable
final class PeekTitle {
  let fleet: FleetStore
  var id: String?
  var width: CGFloat = 250
  init(fleet: FleetStore) { self.fleet = fleet }
}

/// Written as the window writes its own title: the name, and under it where the session is.
private struct PeekName: View {
  let title: PeekTitle
  var body: some View {
    let session = title.id.flatMap(title.fleet.session)
    HStack(spacing: 9) {
      AgentIcon(name: session?.agent, size: 18)
      VStack(alignment: .leading, spacing: 1) {
        HStack(spacing: 6) {
          Text(session?.name ?? title.id ?? "").font(.system(size: 13, weight: .semibold)).truncationMode(.middle)
          if let session { PresenceDot(presence: session.presence, size: 7) }
        }
        if let session {
          HStack(spacing: 4) {
            ProjectIcon(session, size: 12)
            Text([session.isLocal ? nil : session.machine, session.group].compactMap { $0 }.joined(separator: " · "))
          }
          .font(.system(size: 11)).foregroundStyle(.secondary)
        }
      }
      .lineLimit(1)
      Spacer(minLength: 0)
    }
    // In line with the conversation under it.
    .padding(.leading, 13)
    .frame(width: title.width, alignment: .leading)
  }
}
