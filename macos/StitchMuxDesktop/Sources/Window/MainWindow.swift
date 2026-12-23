import AppKit
import SwiftUI

/// The window exists only while it is open. Closing it releases the views and what they followed.
@MainActor
final class MainWindow: NSObject, NSWindowDelegate, NSToolbarDelegate, NSSearchFieldDelegate, NSMenuItemValidation, NSMenuDelegate {
  private let fleet: FleetStore
  private let notifier: Notifier
  let navigation: Navigation
  let actions: SessionActions
  private(set) var window: NSWindow?
  private var split: NSSplitViewController?
  private var content: ContentController?
  private(set) var peek: Peek?
  private var search: NSSearchToolbarItem?
  private var listToolbar: ListToolbar?
  private var focusWatch: NSKeyValueObservation?
  /// The conversations looked at last, with their drafts. Those off screen follow nothing.
  private var conversations: [Conversation] = []
  /// The pages seen while the window is open, as they were left. One off screen asks for nothing.
  private var pages: [Place: NSViewController] = [:]
  /// Outlives the window: what was counted is shown at once, and then counted on.
  let usage = UsageStore()
  private static let kept = 6

  init(fleet: FleetStore, notifier: Notifier, navigation: Navigation = Navigation()) {
    self.fleet = fleet
    self.notifier = notifier
    self.navigation = navigation
    actions = SessionActions(fleet: fleet)
    super.init()
    actions.window = { [weak self] in self?.window?.isVisible == true ? self?.window : nil }
    actions.openSession = { [weak self] address in
      guard let self else { return }
      Task {
        await self.fleet.refreshed()
        self.show(.session(address))
      }
    }
    actions.showText = { [weak self] title, text in
      self?.sheet { close in TextSheet(title: title, text: text, close: close) }
    }
  }

  // MARK: Showing

  func show(_ place: Place? = nil) {
    let window = prepare()
    if let place { go(place) }
    DockPresence.show()
    window.makeKeyAndOrderFront(nil)
    peek?.settle()
    Self.wasOpen = true
  }

  /// Kept for an update, which ends the app and starts the new one.
  private static var wasOpen: Bool {
    get { UserDefaults.standard.bool(forKey: "StitchMux.WindowIsOpen") }
    set { UserDefaults.standard.set(newValue, forKey: "StitchMux.WindowIsOpen") }
  }

  /// After an update: a window that was open is back, behind the work of the person, who did not ask for it now.
  func restore() {
    guard Self.wasOpen else { return }
    let window = prepare()
    DockPresence.show(activating: false)
    window.orderBack(nil)
    peek?.settle()
  }

  func prepare() -> NSWindow {
    if let window { return window }
    let split = NSSplitViewController()
    let sidebar = NSSplitViewItem(sidebarWithViewController: ContentController.hosted(
      Sidebar(fleet: fleet, navigation: navigation, actions: actions)))
    navigation.go = { [weak self] in self?.go($0) }
    navigation.openBeside = { [weak self] in self?.open($0, $1) }
    navigation.pick = { [weak self] in self?.look(at: $0) }
    sidebar.minimumThickness = 210
    sidebar.maximumThickness = 400
    let content = ContentController()
    let main = NSSplitViewItem(viewController: content)
    main.minimumThickness = 420
    let peek = makePeek()
    let inspector = NSSplitViewItem(inspectorWithViewController: ContentController())
    inspector.minimumThickness = 270
    inspector.maximumThickness = 420
    inspector.isCollapsed = true
    split.splitViewItems = [sidebar, main, peek.item, inspector]
    split.splitView.autosaveName = "StitchMux.Columns"

    let size = NSSize(width: 1280, height: 800)
    let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: true)
    window.isReleasedWhenClosed = false
    window.contentViewController = split
    window.setContentSize(size)
    window.contentMinSize = NSSize(width: 700, height: 420)
    window.toolbarStyle = .unified
    window.tabbingMode = .disallowed
    window.delegate = self
    window.center()
    window.setFrameAutosaveName("StitchMux.Window")
    self.window = window
    self.split = split
    listToolbar = ListToolbar(actions: actions, split: split.splitView, fleet: fleet, peek: peek) { [weak self] in self?.navigation.picked = [] }
    self.content = content
    self.peek = peek
    followFocus(window)
    fleet.appear()
    go(navigation.place)
    return window
  }

  func go(_ place: Place) {
    if case .session(let id) = place { navigation.board.show(id) }
    guard let content else {
      navigation.place = place
      return
    }
    if case .session = place { return arrange(focusing: true) }
    if navigation.place == place, content.shows(place) { return }
    navigation.place = place
    peek?.show(nil, animated: false)
    content.show(place, page(place))
    details?.clear()
    inspector?.isCollapsed = true
    setToolbar()
    if place == .sessions { look(at: navigation.picked, animated: false) }
    updateTitle()
  }

  /// Puts the board on screen as it is now. `focusing` moves the keyboard to the focused pane.
  private func arrange(focusing: Bool) {
    guard let content else { return }
    guard let focus = navigation.board.focus else { return go(.sessions) }
    let place = Place.session(focus)
    let isNew = board == nil
    // Before the board: a conversation is one, and it follows its session for one of them.
    peek?.show(nil, animated: false)
    if isNew { content.show(place, makeBoard()) }
    navigation.place = place
    board?.show(navigation.board)
    if isNew || details?.shows(place) != true { details?.show(place, inspectorContent(focus)) }
    if isNew {
      inspector?.isCollapsed = !navigation.showsInspector
      setToolbar()
    }
    updateTitle()
    if focusing { board?.focusComposer() }
  }

  /// One session chosen in the list is shown at its right. With several the last one stays.
  private func look(at chosen: Set<String>, animated: Bool = true) {
    defer { followChosen() }
    guard navigation.place == .sessions, content?.shows(.sessions) == true, chosen.count < 2 else { return }
    navigation.isPeeking = !chosen.isEmpty
    peek?.show(chosen.first, animated: animated)
  }
  /// The title bar over the list speaks about what is chosen in it.
  private func followChosen() {
    guard navigation.place == .sessions, let toolbar = window?.toolbar else { return }
    listToolbar?.show(navigation.picked.compactMap(fleet.session), more: Item.actions, in: toolbar)
    updateTitle()
  }
  private func makePeek() -> Peek {
    Peek(fleet: fleet, calls: .init(
      make: { [weak self] in self?.pane($0) ?? NSViewController() },
      focus: { [weak self] _ in self?.peek?.controller?.focusComposer() },
      close: { [weak self] _ in self?.navigation.picked = [] },
      drop: { [weak self] id, _, _ in self?.navigation.picked = [id] }
    ), expand: { [weak self] in self?.go(.session($0)) })
  }

  var board: BoardController? { content?.current as? BoardController }
  var shown: NSViewController? { content?.current }
  private func makeBoard() -> BoardController {
    BoardController(fleet: fleet, calls: .init(
      make: { [weak self] in self?.pane($0) ?? NSViewController() },
      focus: { [weak self] in self?.focus($0, moving: true) },
      close: { [weak self] in self?.closePane($0) },
      drop: { [weak self] id, edge, target in
        guard let self else { return }
        if let edge { open(id, edge, of: target) } else {
          navigation.board.replace(target, with: id)
          arrange(focusing: true)
        }
      },
      resized: { [weak self] column, shares in
        if let column { self?.navigation.board.resize(column: column, heights: shares) } else { self?.navigation.board.resize(widths: shares) }
      }))
  }

  /// Opens a session next to a pane, or next to the focused one.
  func open(_ id: String, _ edge: Board.Edge, of target: String? = nil) {
    guard let target = target ?? navigation.board.focus else { return go(.session(id)) }
    // Too narrow for one more column: under the pane there may still be room.
    let edges: [Board.Edge] = edge == .left || edge == .right ? [edge, .below] : [edge]
    guard let place = edges.first(where: { board?.fits($0, of: target) ?? true }) else { return NSSound.beep() }
    navigation.board.open(id, place, of: target)
    arrange(focusing: true)
  }
  private func focus(_ id: String, moving: Bool) {
    if navigation.board.focus != id {
      navigation.board.select(id)
      arrange(focusing: moving)
    } else if moving { board?.focusComposer() }
  }
  private func closePane(_ id: String) {
    navigation.board.remove(id)
    arrange(focusing: true)
  }
  /// Wherever the keyboard goes, by a click or by Tab, that pane becomes the focused one.
  private func followFocus(_ window: NSWindow) {
    focusWatch = window.observe(\.firstResponder) { [weak self] _, _ in
      Task { @MainActor in
        guard let self, let view = self.window?.firstResponder as? NSView, let id = self.board?.pane(holding: view) else { return }
        self.focus(id, moving: false)
      }
    }
  }

  private func setToolbar() {
    let toolbar = NSToolbar(identifier: "StitchMux.\(board == nil ? navigation.place == .letters ? "letters" : "page" : "session")")
    toolbar.delegate = self
    toolbar.displayMode = .iconOnly
    window?.toolbar = toolbar
  }

  /// A place in a conversation, wherever the conversation is loaded up to.
  func show(session: String, line: Int) {
    show(.session(session))
    conversation(session)?.reveal(line)
  }

  /// The fleet changed.
  func follow() {
    guard window != nil else { return }
    updateTitle()
    peek?.fleetChanged()
    followChosen()
    guard let board, case .session(let id) = navigation.place else { return }
    let had = current != nil
    board.fleetChanged()
    // The session appeared, or got a conversation of its own, after its page was opened.
    if !had, current != nil { details?.show(navigation.place, inspectorContent(id)) }
  }

  private func updateTitle() {
    guard let window else { return }
    guard case .session(let id) = navigation.place else {
      window.title = navigation.place.title
      let picked = navigation.picked.count
      window.subtitle = navigation.place != .sessions ? "" : picked > 0 ? "\(picked) selected" : Amount.count(fleet.sessions.count { $0.presence != .archived }, "session")
      return
    }
    let session = fleet.session(id)
    window.title = session?.name ?? id
    let machine = session.flatMap { $0.isLocal ? nil : $0.machine }
    window.subtitle = [session?.presence.title, machine, session?.group].compactMap { $0 }.joined(separator: " · ")
  }

  private func page(_ place: Place) -> NSViewController {
    if let page = pages[place] { return page }
    if place == .usage { usage.isSeen = { [weak self] in self?.window?.occlusionState.contains(.visible) ?? false } }
    let page = make(place)
    // The list of sessions reads nothing of its own, and begins without a choice.
    if place != .sessions { pages[place] = page }
    return page
  }
  private func make(_ place: Place) -> NSViewController {
    let go: (Place) -> Void = { [weak self] in self?.go($0) }
    switch place {
    case .sessions: return ContentController.hosted(SessionsTable(fleet: fleet, navigation: navigation, actions: actions, go: go))
    case .letters: return ContentController.hosted(LettersPage(fleet: fleet, open: go))
    case .search:
      return ContentController.hosted(SearchPage(fleet: fleet, open: { [weak self] in self?.show(session: $0, line: $1) },
                                                 showText: { [weak self] in self?.actions.showText($0, $1) }))
    case .accounts: return ContentController.hosted(AccountsPage(fleet: fleet, actions: actions, navigation: navigation, go: go))
    case .usage: return ContentController.hosted(UsagePage(fleet: fleet, actions: actions, store: usage, go: go))
    case .machines:
      return ContentController.hosted(MachinesPage(fleet: fleet, actions: actions, notifier: notifier,
                                                   adopt: { [weak self] in self?.adopt() }))
    case .session: return NSViewController()
    }
  }
  private func pane(_ id: String) -> NSViewController {
    guard let conversation = conversation(id) else {
      return ContentController.hosted(NoConversation(fleet: fleet, id: id, actions: actions))
    }
    return ConversationController(
      conversation: conversation, actions: actions,
      open: { [weak self] in self?.open($0, of: conversation) }, rewind: { [weak self] in self?.rewind(conversation, to: $0) })
  }

  private func conversation(_ id: String) -> Conversation? {
    guard let session = fleet.session(id), let peer = session.peer else { return nil }
    if let index = conversations.firstIndex(where: { $0.id == id && $0.peer == peer }) {
      conversations.append(conversations.remove(at: index))
      return conversations.last
    }
    let conversation = Conversation(fleet: fleet, session: session, peer: peer)
    conversations.append(conversation)
    // What is on the board is in use, however many there are.
    if conversations.count > Self.kept, let old = conversations.firstIndex(where: { !navigation.board.contains($0.id) }) { conversations.remove(at: old) }
    return conversation
  }
  var current: Conversation? { (board?.focused ?? peek?.controller)?.conversation }
  private var session: Session? {
    if case .session(let id) = navigation.place { fleet.session(id) } else { peek?.id.flatMap(fleet.session) }
  }

  private var inspector: NSSplitViewItem? { split?.splitViewItems.last }
  /// An item keeps its controller for good: AppKit refuses to replace it, only its content changes.
  private var details: ContentController? { inspector?.viewController as? ContentController }
  private func inspectorContent(_ id: String) -> NSViewController {
    ContentController.hosted(Inspector(fleet: fleet, id: id, conversation: conversation(id), actions: actions,
      open: { [weak self] agent in
        guard let self, let conversation = conversation(id) else { return }
        open(agent, of: conversation)
      }))
  }

  // MARK: Sheets

  func sheet(_ make: (@escaping () -> Void) -> some View) {
    guard let window, let root = window.contentViewController else { return }
    let host = NSHostingController(rootView: AnyView(EmptyView()))
    host.rootView = AnyView(make { [weak host] in host.map { root.dismiss($0) } })
    host.sizingOptions = [.preferredContentSize]
    root.presentAsSheet(host)
  }

  @objc private func writeLetter() {
    sheet { close in LetterSheet(fleet: fleet, close: close) }
  }
  @objc func newSession() {
    show()
    sheet { close in
      NewSessionSheet(launcher: actions.launcher, workspace: session?.isLocal == true ? session?.row.dir : nil, close: close) { [weak self] in
        self?.actions.openSession($0)
      }
    }
  }
  /// One more beside the session in front, without a question.
  @objc private func anotherSession() { session.map { actions.run(.another, on: [$0]) } }
  @objc func adopt() {
    show()
    sheet { close in
      ExternalSheet(fleet: fleet, close: close) { [weak self] in self?.actions.openSession($0) }
    }
  }
  @objc private func openQuickly() { choose(beside: false) }
  @objc private func openBeside() { choose(beside: navigation.board.focus != nil) }
  private func choose(beside: Bool) {
    show()
    sheet { close in
      OpenSessionSheet(fleet: fleet, title: beside ? "Open on the Right" : "Open Session", close: close, open: { [weak self] id, beside in
        if beside { self?.open(id, .right) } else { self?.go(.session(id)) }
      }, beside: beside)
    }
  }
  private func open(_ agent: API.MessageSubagent, of conversation: Conversation) {
    guard let session = conversation.session else { return }
    let child = Conversation(fleet: fleet, session: session, peer: conversation.peer, subagent: agent)
    sheet { close in SubagentSheet(conversation: child, actions: actions, close: close) }
  }
  private func rewind(_ conversation: Conversation, to message: String) {
    // The contract names the message; the block inside it is the app's own detail.
    let id = message.split(separator: ":").first.map(String.init) ?? message
    actions.attempt("The files were not restored") { [actions, fleet] in
      let plan = try await fleet.control.rewind(conversation.peer, message: id, dryRun: true)
      guard plan.canRewind else { throw Command.Failure(text: plan.error ?? "Nothing was recorded for this message.") }
      guard !plan.filesChanged.isEmpty else { throw Command.Failure(text: "No file has changed since this message.") }
      let files = plan.filesChanged.prefix(12).map(shortPath).joined(separator: "\n")
      let more = plan.filesChanged.count > 12 ? "\nand \(plan.filesChanged.count - 12) more" : ""
      guard await actions.confirm(
        "Restore \(Amount.count(plan.filesChanged.count, "file")) to this message?",
        "Lines added: \(plan.insertions ?? 0), removed: \(plan.deletions ?? 0). The conversation stays as it is.\n\n\(files)\(more)",
        button: "Restore", isDestructive: true) else { return }
      let done = try await fleet.control.rewind(conversation.peer, message: id, dryRun: false)
      if !done.canRewind { throw Command.Failure(text: done.error ?? "The runtime refused.") }
    }
  }

  // MARK: Window

  /// A person's Quit: the window goes with whatever sheet hangs on it.
  func close() {
    guard let window else { return }
    window.attachedSheet.map { window.endSheet($0) }
    window.close()
  }
  func windowWillClose(_ notification: Notification) {
    Self.wasOpen = false
    focusWatch = nil
    peek?.show(nil, animated: false)
    content?.clear()
    pages = [:]
    window?.toolbar = nil
    window?.contentViewController = nil
    window = nil
    split = nil
    listToolbar = nil
    content = nil
    peek = nil
    search = nil
    fleet.disappear()
    DockPresence.hide()
  }

  // MARK: Toolbar

  private enum Item {
    static let new = NSToolbarItem.Identifier("new")
    static let write = NSToolbarItem.Identifier("write")
    static let steps = NSToolbarItem.Identifier("steps")
    static let actions = NSToolbarItem.Identifier("actions")
    static let terminal = NSToolbarItem.Identifier("terminal")
    static let search = NSToolbarItem.Identifier("search")
    static let inspector = NSToolbarItem.Identifier("inspector")
  }

  func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    let start: [NSToolbarItem.Identifier] = [.toggleSidebar, .flexibleSpace, Item.new, .sidebarTrackingSeparator, .flexibleSpace]
    guard board != nil else { return navigation.place == .letters ? start + [Item.write] : start }
    return start + [Item.steps, Item.terminal, Item.actions, Item.search, Item.inspector]
  }
  func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { toolbarDefaultItemIdentifiers(toolbar) }

  func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier identifier: NSToolbarItem.Identifier,
               willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
    func button(_ title: String, _ symbol: String, _ tip: String, _ action: Selector) -> NSToolbarItem {
      let item = NSToolbarItem(itemIdentifier: identifier)
      item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
      item.label = title
      item.toolTip = tip
      item.target = self
      item.action = action
      return item
    }
    switch identifier {
    case Item.write: return button("Write a Letter", "envelope.badge", "Write a letter", #selector(writeLetter))
    case Item.new: return button("New Session", "square.and.pencil", "New session (⌘N)", #selector(newSession))
    case Item.steps:
      let item = NSMenuToolbarItem(itemIdentifier: identifier)
      item.image = NSImage(systemSymbolName: "list.bullet.indent", accessibilityDescription: "Detail")
      item.label = "Detail"
      item.toolTip = "How much of the agent’s work is shown"
      item.showsIndicator = false
      item.menu = NSMenu()
      addDetails(to: item.menu)
      return item
    case Item.terminal: return button("Terminal", "terminal", "Open in Terminal", #selector(openTerminal))
    case Item.inspector: return button("Details", "sidebar.trailing", "Show or hide details", #selector(toggleInspector))
    case Item.actions:
      let item = NSMenuToolbarItem(itemIdentifier: identifier)
      item.image = NSImage(systemSymbolName: "ellipsis.circle", accessibilityDescription: "Actions")
      item.label = "Actions"
      item.toolTip = "Actions"
      item.showsIndicator = false
      let menu = NSMenu()
      menu.delegate = self
      item.menu = menu
      return item
    case Item.search:
      let item = NSSearchToolbarItem(itemIdentifier: identifier)
      item.searchField.delegate = self
      item.searchField.placeholderString = "Find in conversation"
      item.preferredWidthForSearchField = 200
      search = item
      return item
    default: return listToolbar?.item(identifier)
    }
  }

  /// The action menus of the toolbar and of the menu bar are built when they open.
  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    guard let session else { return }
    func add(_ list: [SessionAction], to menu: NSMenu) {
      for action in list where action.applies(to: session) {
        let item = ClosureItem(action.title) { [actions] in actions.run(action, on: [session]) }
        item.showSymbol(action.symbol)
        menu.addItem(item)
      }
    }
    for group in SessionAction.groups {
      if menu.numberOfItems > 0, menu.items.last?.isSeparatorItem == false { menu.addItem(.separator()) }
      add(group, to: menu)
    }
    menu.addItem(.separator())
    let settings = NSMenu()
    add(SessionAction.settings, to: settings)
    let item = menu.addItem(withTitle: "Settings", action: nil, keyEquivalent: "")
    item.submenu = settings
    item.showSymbol("slider.horizontal.3")
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
    guard control === search?.searchField, command == #selector(NSResponder.insertNewline) else { return false }
    find(later: NSApp.currentEvent?.modifierFlags.contains(.shift) == true)
    return true
  }
  private func find(later: Bool) {
    guard let words = search?.searchField.stringValue, !words.isBlank,
          let page = board?.focused else { return }
    if !page.find(words, backwards: !later) { NSSound.beep() }
  }

  @objc private func showDetail(_ sender: NSMenuItem) { DetailChoice.shared.detail = Detail.allCases[sender.tag] }
  private func addDetails(to menu: NSMenu, keys: Bool = false) {
    for (index, detail) in Detail.allCases.enumerated() {
      let item = menu.addItem(withTitle: detail.title, action: #selector(showDetail(_:)), keyEquivalent: keys ? "\(index + 1)" : "")
      item.keyEquivalentModifierMask = [.command, .option]
      item.target = self
      item.tag = index
    }
  }
  @objc private func openTerminal() { if let session { actions.run(.terminal, on: [session]) } }
  @objc private func toggleInspector() {
    guard let inspector else { return }
    navigation.showsInspector = inspector.isCollapsed
    inspector.animator().isCollapsed.toggle()
  }
  @objc private func beginFind() {
    if case .session = navigation.place { search?.beginSearchInteraction() } else { show(.search) }
  }
  @objc private func findPrevious() { find(later: false) }
  @objc private func findNext() { find(later: true) }
  @objc private func searchEverywhere() { show(.search) }
  @objc private func interrupt() {
    guard let current else { return }
    actions.attempt("The turn was not stopped") { try await current.interrupt() }
  }
  @objc private func refresh() {
    fleet.refresh()
    current?.refresh()
  }
  @objc private func showWindow() { show() }
  @objc private func nextPane() { navigation.board.next(1).map { focus($0, moving: true) } }
  @objc private func previousPane() { navigation.board.next(-1).map { focus($0, moving: true) } }
  /// The focused pane while there are several, then the window.
  @objc private func closeFrontmost() {
    if NSApp.keyWindow === window, window?.attachedSheet == nil, board != nil, navigation.board.panes.count > 1, let id = navigation.board.focus {
      closePane(id)
    } else if NSApp.keyWindow === window, window?.attachedSheet == nil, peek?.id != nil { navigation.picked = [] } else { NSApp.keyWindow?.performClose(nil) }
  }
  @objc private func showPage(_ sender: NSMenuItem) { show(Place.pages[sender.tag]) }
  /// The next session that waits for somebody.
  @objc private func nextWaiting() {
    let waiting = fleet.attention.map(\.id)
    guard !waiting.isEmpty else { return NSSound.beep() }
    let after = session.flatMap { waiting.firstIndex(of: $0.id) }.map { ($0 + 1) % waiting.count } ?? 0
    show(.session(waiting[after]))
  }

  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    switch item.action {
    case #selector(showPage(_:)):
      item.state = window != nil && Place.pages[item.tag] == navigation.place ? .on : .off
      return true
    case #selector(showDetail(_:)):
      item.state = Detail.allCases[item.tag] == DetailChoice.shared.detail ? .on : .off
      return true
    case #selector(toggleInspector), #selector(findNext), #selector(findPrevious): return board?.focused != nil
    case #selector(openTerminal): return current != nil
    case #selector(nextPane), #selector(previousPane): return board != nil && navigation.board.panes.count > 1
    case #selector(closeFrontmost):
      item.title = peek?.id != nil || board != nil && navigation.board.panes.count > 1 ? "Close Pane" : "Close"
      return NSApp.keyWindow != nil
    case #selector(anotherSession): return session.map { SessionAction.another.applies(to: $0) } == true
    case #selector(interrupt): return current?.canInterrupt == true
    case #selector(nextWaiting): return !fleet.attention.isEmpty
    default: return true
    }
  }

  // MARK: Menu

  func menu(quitOptions: NSMenuItem) -> NSMenu {
    let bar = NSMenu()
    func group(_ title: String) -> NSMenu {
      let menu = NSMenu(title: title)
      bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
      return menu
    }
    @discardableResult
    func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
      item.keyEquivalentModifierMask = modifiers
      item.target = self
      return item
    }
    let app = group(AppIdentity.name)
    app.addItem(withTitle: "About \(AppIdentity.name)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    app.addItem(.separator())
    app.addItem(withTitle: "Hide \(AppIdentity.name)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    app.addItem(withTitle: "Quit \(AppIdentity.name)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    app.addItem(quitOptions)
    let file = group("File")
    add(file, "New Session…", #selector(newSession), "n")
    add(file, SessionAction.another.title, #selector(anotherSession), "n", [.command, .option])
    add(file, "Take Over a Conversation…", #selector(adopt), "n", [.command, .shift])
    file.addItem(.separator())
    add(file, "Open Session…", #selector(openQuickly), "o")
    add(file, "Open on the Right…", #selector(openBeside), "o", [.command, .option])
    file.addItem(.separator())
    add(file, "Close", #selector(closeFrontmost), "w")
    file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "W")
    let edit = group("Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    edit.addItem(.separator())
    add(edit, "Find…", #selector(beginFind), "f")
    add(edit, "Find Earlier", #selector(findPrevious), "g")
    add(edit, "Find Later", #selector(findNext), "g", [.command, .shift])
    add(edit, "Search All Conversations…", #selector(searchEverywhere), "f", [.command, .shift])
    let view = group("View")
    for (index, place) in Place.pages.enumerated() { add(view, place.title, #selector(showPage(_:)), "\(index + 1)").tag = index }
    view.addItem(.separator())
    addDetails(to: view, keys: true)
    view.addItem(.separator())
    add(view, "Show or Hide Details", #selector(toggleInspector), "i", [.command, .option])
    add(view, "Refresh", #selector(refresh), "r")
    let session = group("Session")
    add(session, "Next Waiting for You", #selector(nextWaiting), "j")
    add(session, "Stop the Turn", #selector(interrupt), ".")
    add(session, "Open in Terminal", #selector(openTerminal), "t")
    session.addItem(.separator())
    let actions = NSMenu(title: "Actions")
    actions.delegate = self
    session.addItem(withTitle: "Actions", action: nil, keyEquivalent: "").submenu = actions
    let windows = group("Window")
    add(windows, AppIdentity.name, #selector(showWindow), "0")
    add(windows, "Next Pane", #selector(nextPane), "]", [.command, .shift])
    add(windows, "Previous Pane", #selector(previousPane), "[", [.command, .shift])
    windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    NSApp.windowsMenu = windows
    return bar
  }
}

private extension NSMenuItem {
  /// From macOS 27 a menu hides the images of its items unless each says otherwise. By name: the app is
  /// compiled where it is installed, and an earlier SDK does not declare the property.
  func showSymbol(_ name: String) {
    image = NSImage(systemSymbolName: name, accessibilityDescription: nil)
    let visibility = "preferredImageVisibility"
    if responds(to: NSSelectorFromString(visibility)) { setValue(1, forKey: visibility) }
  }
}

/// Holds the page the window shows.
@MainActor
final class ContentController: NSViewController {
  private(set) var current: NSViewController?
  private var place: Place?

  override func loadView() { view = NSView() }
  func shows(_ place: Place) -> Bool { self.place == place }

  func show(_ place: Place, _ next: NSViewController) {
    clear()
    self.place = place
    addChild(next)
    next.view.frame = view.bounds
    next.view.autoresizingMask = [.width, .height]
    view.addSubview(next.view)
    current = next
  }
  func clear() {
    current?.view.removeFromSuperview()
    current?.removeFromParent()
    current = nil
    place = nil
  }

  /// The split view sets the size. The hosted content must not resize the window.
  static func hosted(_ root: some View) -> NSViewController {
    let controller = NSHostingController(rootView: root)
    controller.sizingOptions = []
    return controller
  }
}

/// A session with nothing to read: gone, or not started once.
private struct NoConversation: View {
  let fleet: FleetStore
  let id: String
  let actions: SessionActions
  var body: some View {
    if let session = fleet.session(id) {
      ContentUnavailableView {
        Label("No conversation yet", systemImage: "bubble.left.and.bubble.right")
      } description: { Text("“\(session.name)” gets one when its agent starts.") } actions: {
        Button("Open in Terminal") { actions.run(.terminal, on: [session]) }
      }
    } else if !fleet.loaded { ProgressView() } else {
      ContentUnavailableView("“\(id)” is gone", systemImage: "questionmark.folder", description: Text("It was removed or renamed."))
    }
  }
}
