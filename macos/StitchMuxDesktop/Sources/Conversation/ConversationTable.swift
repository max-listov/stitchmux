import AppKit
import Observation

/// The conversation as a native table: thousands of messages, only the visible ones drawn.
@MainActor
final class ConversationTable: NSViewController, NSTableViewDelegate, NSTableViewDataSource, NSMenuDelegate {
  private let conversation: any Feed
  private let open: (API.MessageSubagent) -> Void
  private let rewind: (String) -> Void
  private let table = NSTableView()
  private let scroll = NSScrollView()
  private let jump = NSButton()
  /// The day of what is read, over the messages while they move.
  private let day = DayPill(floats: true)
  /// The room under the header: a day that is pushed out leaves it instead of rising over the title.
  private let sky = Sky()
  private var days: [Days.Mark] = []
  private var passing: Task<Void, Never>?
  /// The mark the floating day stands for: it is not shown twice.
  private var stoodFor: String?
  private let layout = EntryLayout()
  private lazy var pictures: PictureStore = {
    let store = PictureStore { [conversation] in try await conversation.read($0) }
    store.failed = { [weak self] in self?.lose($0) }
    return store
  }()
  /// The rows: the conversation's entries as the chosen detail arranges them.
  private var entries: [Entry] = []
  private var arrangement = Arrangement()
  private var follows = true
  private var width: CGFloat = 0
  private var height: CGFloat = 0
  private let fade = CAGradientLayer()
  /// How much of the lower edge something lies over. The messages go on under it and dissolve there.
  var covered: CGFloat = 0 {
    didSet {
      guard covered != oldValue else { return }
      scroll.contentInsets.bottom = covered
      height = 0
      view.needsLayout = true
    }
  }
  private var moving = false

  init(conversation: any Feed, open: @escaping (API.MessageSubagent) -> Void, rewind: @escaping (String) -> Void) {
    self.conversation = conversation
    self.open = open
    self.rewind = rewind
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { nil }

  override func loadView() {
    let column = NSTableColumn(identifier: .init("entry"))
    column.resizingMask = .autoresizingMask
    table.addTableColumn(column)
    table.headerView = nil
    table.style = .plain
    table.backgroundColor = .clear
    table.selectionHighlightStyle = .none
    table.intercellSpacing = .zero
    table.usesAutomaticRowHeights = false
    table.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
    table.delegate = self
    table.dataSource = self
    table.menu = NSMenu()
    table.menu?.delegate = self
    table.setAccessibilityLabel("Conversation")
    scroll.documentView = table
    scroll.hasVerticalScroller = true
    scroll.drawsBackground = false
    scroll.automaticallyAdjustsContentInsets = false
    scroll.contentView.postsBoundsChangedNotifications = true
    scroll.autoresizingMask = [.width, .height]
    NotificationCenter.default.addObserver(self, selector: #selector(scrolled),
      name: NSView.boundsDidChangeNotification, object: scroll.contentView)
    // The table takes its width from the scroll view, and that may be after the layout that asked for it.
    table.postsFrameChangedNotifications = true
    NotificationCenter.default.addObserver(self, selector: #selector(widened),
      name: NSView.frameDidChangeNotification, object: table)
    // Only what a person scrolls: the conversation also moves by itself as it is written.
    NotificationCenter.default.addObserver(self, selector: #selector(leafed),
      name: NSScrollView.didLiveScrollNotification, object: scroll)
    NotificationCenter.default.addObserver(self, selector: #selector(dayChanged), name: .NSCalendarDayChanged, object: nil)

    jump.image = NSImage(systemSymbolName: "arrow.down", accessibilityDescription: "Jump to the latest message")
    jump.bezelStyle = .circular
    jump.target = self
    jump.action = #selector(jumpToEnd)
    jump.toolTip = "Jump to the latest message"
    jump.isHidden = true
    jump.autoresizingMask = [.minXMargin, .maxYMargin]

    let root = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 400))
    scroll.frame = root.bounds
    root.addSubview(scroll)
    jump.frame = NSRect(x: root.bounds.width - EntryLayout.gutter + 6, y: 14, width: 32, height: 32)
    root.addSubview(jump)
    day.alphaValue = 0
    sky.clipsToBounds = true
    sky.addSubview(day)
    root.addSubview(sky)
    view = root
    root.wantsLayer = true
    fade.colors = [0, 0, 0.4, 1, 1].map { NSColor.black.withAlphaComponent($0).cgColor }
    observe()
  }

  // MARK: Content

  private func observe() {
    withObservationTracking {
      arrange()
      if let line = conversation.target, !conversation.loadingOlder { show(line: line) }
    } onChange: { [weak self] in
      Task { @MainActor in self?.observe() }
    }
  }

  private func arrange() {
    let isWorking = conversation.isWorking
    apply(arrangement.rows(conversation.entries, detail: DetailChoice.shared.detail, isWorking: isWorking,
                           since: isWorking ? conversation.turnStarted : nil))
  }

  private func apply(_ next: [Entry]) {
    let old = entries
    guard next != old else { return }
    let anchor = follows ? nil : anchor()
    var head = 0
    while head < min(old.count, next.count), old[head].id == next[head].id { head += 1 }
    var tail = 0
    while tail < min(old.count, next.count) - head, old[old.count - 1 - tail].id == next[next.count - 1 - tail].id { tail += 1 }
    entries = next
    days = next.indices.compactMap { row in if case .day(let date) = next[row].kind { .init(row: row, date: date) } else { nil } }
    var changed = IndexSet((0..<head).filter { old[$0] != next[$0] })
    changed.formUnion(IndexSet((0..<tail).filter { old[old.count - 1 - $0] != next[next.count - 1 - $0] }.map { next.count - 1 - $0 }))
    moving = true
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0
      table.beginUpdates()
      table.removeRows(at: IndexSet(head..<(old.count - tail)), withAnimation: [])
      table.insertRows(at: IndexSet(head..<(next.count - tail)), withAnimation: [])
      table.endUpdates()
      if !changed.isEmpty {
        table.noteHeightOfRows(withIndexesChanged: changed)
        table.reloadData(forRowIndexes: changed, columnIndexes: [0])
      }
    }
    if next.count < old.count { layout.forget(except: Set(next.map(\.id))) }
    restore(anchor)
    moving = false
    scrolled()
  }

  /// What the reader looks at: a row and how far its top is above the window's.
  private func anchor() -> (id: String, offset: CGFloat)? {
    let visible = table.visibleRect
    let row = table.row(at: NSPoint(x: 1, y: visible.minY + 1))
    guard entries.indices.contains(row) else { return nil }
    // The line that says how much is loaded stays on top whatever arrives below it, and so may its day.
    let place = entries[row...].firstIndex { !$0.isMark } ?? row
    return (entries[place].id, visible.minY - table.rect(ofRow: place).minY)
  }
  private func restore(_ anchor: (id: String, offset: CGFloat)?) {
    if follows { return toEnd() }
    guard let anchor, let row = entries.firstIndex(where: { $0.id == anchor.id }) else { return }
    scroll(to: table.rect(ofRow: row).minY + anchor.offset)
  }
  private func scroll(to y: CGFloat) {
    scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
    scroll.reflectScrolledClipView(scroll.contentView)
    settle()
  }
  /// Rows inserted and scrolled to in one step may be left where the insertion began: AppKit knows
  /// the right place and does not move the view there.
  private func settle() {
    table.enumerateAvailableRowViews { [table] view, row in
      let place = table.rect(ofRow: row)
      if view.frame != place, !place.isEmpty { view.frame = place }
    }
  }
  /// Puts a row a little below the toolbar and points at it.
  private func reveal(row: Int) {
    follows = false
    scroll(to: max(-scroll.contentInsets.top, table.rect(ofRow: row).minY - scroll.contentInsets.top - 60))
    flash(row)
  }
  private func toEnd() {
    guard !entries.isEmpty else { return }
    table.scrollRowToVisible(entries.count - 1)
    let clip = scroll.contentView
    clip.scroll(to: NSPoint(x: 0, y: max(-scroll.contentInsets.top, table.frame.height - clip.bounds.height + scroll.contentInsets.bottom)))
    scroll.reflectScrolledClipView(clip)
    settle()
  }

  private func show(line: Int) {
    let all = conversation.entries
    guard let entry = all.last(where: { ($0.seq ?? .max) <= line }) ?? all.first else { return }
    show(entry)
    conversation.revealed()
  }
  /// Brings an entry into sight, out of the group or the part of a message it is hidden in.
  private func show(_ entry: Entry) {
    if !entries.contains(where: { $0.id == entry.id }) {
      arrangement.reveal(entry.id)
      follows = false
      arrange()
    }
    guard let row = entries.firstIndex(where: { $0.id == entry.id }) ?? entries.lastIndex(where: { ($0.seq ?? .max) <= entry.seq ?? 0 }) else { return }
    if case .user = entries[row].kind, layout.expanded.insert(entry.id).inserted { resize(row) }
    reveal(row: row)
  }

  /// The next entry above or below the visible ones that contains the words.
  func find(_ words: String, backwards: Bool) -> Bool {
    let query = words.trimmed
    let all = DetailChoice.shared.detail == .none ? conversation.entries.filter { !$0.isStep } : conversation.entries
    guard !query.isEmpty, !all.isEmpty else { return false }
    let start = found.flatMap { id in all.firstIndex { $0.id == id } } ?? all.count
    let order = backwards ? Array((0..<start).reversed()) + Array((start..<all.count).reversed())
      : Array(min(start + 1, all.count)..<all.count) + Array(0..<min(start + 1, all.count))
    guard let place = order.first(where: { all[$0].text.localizedCaseInsensitiveContains(query) }) else { return false }
    found = all[place].id
    show(all[place])
    return true
  }
  private var found: String?

  private func flash(_ row: Int) {
    guard let view = table.rowView(atRow: row, makeIfNecessary: true) else { return }
    view.wantsLayer = true
    let glow = CABasicAnimation(keyPath: "backgroundColor")
    glow.fromValue = Palette.accent.withAlphaComponent(0.35).cgColor
    glow.toValue = NSColor.clear.cgColor
    glow.duration = 1.2
    view.layer?.add(glow, forKey: "found")
  }

  // MARK: Scrolling

  @objc private func scrolled() {
    // The room itself changed: `viewDidLayout` keeps the end in sight, and the reader has not moved.
    guard !moving, !entries.isEmpty, height == view.bounds.height else { return }
    let clip = scroll.contentView.bounds
    let below = table.frame.height + scroll.contentInsets.bottom - clip.maxY
    follows = below < 40
    if jump.isHidden != (below < 400) { jump.isHidden = below < 400 }
    if clip.minY < clip.height * 1.5 { conversation.loadOlder() }
    if stoodFor != nil { placeDay() }
  }

  /// Says the day while the reader leafs through the conversation, and a moment longer.
  @objc private func leafed() {
    placeDay()
    guard stoodFor != nil else { return }
    if day.alphaValue < 1 { fadeDay(to: 1) }
    passing?.cancel()
    passing = Task { [weak self] in
      guard (try? await Task.sleep(for: .milliseconds(800))) != nil else { return }
      self?.standFor(nil)
      self?.fadeDay(to: 0)
    }
  }
  private func fadeDay(to alpha: CGFloat) {
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.18
      day.animator().alphaValue = alpha
    }
  }
  private func placeDay() {
    let line = scroll.contentView.bounds.minY + scroll.contentInsets.top + Days.gap
    guard let current = Days.current(days, at: line, top: { table.rect(ofRow: $0.row).minY + DayRow.above }) else {
      standFor(nil)
      day.alphaValue = 0
      return
    }
    standFor(entries[current.mark.row].id)
    let size = day.show(current.mark.date)
    let content = EntryLayout.content(table.bounds.width)
    day.frame = NSRect(x: (content.x + (content.width - size.width) / 2).rounded(),
                       y: Days.gap + current.shift, width: size.width, height: size.height)
    sky.frame = NSRect(x: 0, y: view.bounds.height - scroll.contentInsets.top - Days.height * 2, width: view.bounds.width, height: Days.height * 2)
  }
  private func standFor(_ id: String?) {
    guard stoodFor != id else { return }
    let before = stoodFor
    stoodFor = id
    for id in [before, id] {
      guard let id, let row = days.first(where: { entries[$0.row].id == id })?.row else { continue }
      table.view(atColumn: 0, row: row, makeIfNecessary: false)?.alphaValue = id == stoodFor ? 0 : 1
    }
  }
  @objc private nonisolated func dayChanged() { Task { @MainActor [weak self] in self?.refreshVisible() } }
  func scrollWheel(under event: NSEvent) { scroll.scrollWheel(with: event) }
  @objc private func jumpToEnd() {
    follows = true
    toEnd()
    scrolled()
  }

  @objc private func widened() { if isViewLoaded, table.bounds.width != width { view.needsLayout = true } }
  override func viewDidLayout() {
    super.viewDidLayout()
    place()
    // Something grew over the messages or left: the end stays in sight if it was.
    if height != view.bounds.height {
      height = view.bounds.height
      if follows { toEnd() }
    }
    let next = table.bounds.width
    guard next != width, next > 0 else { return }
    let narrower = EntryLayout.content(next).width != EntryLayout.content(width).width
    let anchor = follows ? nil : anchor()
    width = next
    moving = true
    if narrower {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0
        // While the window or a divider is dragged only the visible rows are measured.
        let rows = isDragged ? Range(table.rows(in: table.visibleRect)) ?? 0..<0 : 0..<entries.count
        table.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: rows))
        if isDragged { measureRest() }
      }
    }
    refreshVisible()
    restore(anchor)
    moving = false
  }

  private func place() {
    let bounds = view.bounds
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    view.layer?.mask = covered > 0 ? fade : nil
    fade.frame = bounds
    // They are gone soon after its upper edge, however tall it is: words between two cards are noise.
    fade.locations = [0, covered - 90, covered - 34, covered + 14, bounds.height].map { NSNumber(value: min(1, max(0, $0 / max(1, bounds.height)))) }
    CATransaction.commit()
    let top = view.safeAreaInsets.top
    if scroll.contentInsets.top != top { scroll.contentInsets.top = top }
    jump.setFrameOrigin(NSPoint(x: jump.frame.minX, y: covered + 14))
  }

  static var isPressed: () -> Bool = { NSEvent.pressedMouseButtons & 1 != 0 }
  private var isDragged: Bool { view.inLiveResize || Self.isPressed() }
  private var rest: Task<Void, Never>?
  /// The other rows, once the button is up: until then they have the heights of another width.
  private func measureRest() {
    guard rest == nil else { return }
    rest = Task { [weak self] in
      while self?.isDragged == true { try? await Task.sleep(for: .milliseconds(50)) }
      self?.rest = nil
      self?.measure()
    }
  }
  private func measure() {
    let anchor = follows ? nil : anchor()
    moving = true
    table.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<entries.count))
    refreshVisible()
    restore(anchor)
    moving = false
  }

  private func refreshVisible() {
    guard let rows = Range(table.rows(in: table.visibleRect)) else { return }
    table.reloadData(forRowIndexes: IndexSet(integersIn: rows), columnIndexes: [0])
  }

  // MARK: Rows

  func numberOfRows(in tableView: NSTableView) -> Int { entries.count }
  func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
    guard entries.indices.contains(row) else { return 1 }
    return layout.height(entries[row], width: max(200, table.bounds.width))
  }
  func tableView(_ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
    guard entries.indices.contains(row) else { return nil }
    let entry = entries[row]
    let host: RowHost
    switch entry.kind {
    case .user, .assistant:
      host = reuse("message") { MessageRow() }
      (host.content as? MessageRow)?.toggle = { [weak self] in self?.toggle(entry.id) }
    case .steps, .activity:
      host = reuse("work") { [pictures] in WorkRow(pictures: pictures) }
      (host.content as? WorkRow)?.toggle = { [weak self] in self?.regroup(entry.id) }
    case .changes:
      host = reuse("changes") { ChangesRow() }
      let row = host.content as? ChangesRow
      row?.toggle = { [weak self] in self?.regroup(entry.id) }
      row?.open = conversation.opensFiles ? { file in
        if !NSWorkspace.shared.open(URL(filePath: file.path)) { NSSound.beep() }
      } : nil
    case .tool, .reasoning, .notice:
      host = reuse("step") { StepRow() }
      (host.content as? StepRow)?.toggle = { [weak self] in self?.toggle(entry.id) }
    case .picture: host = reuse("picture") { [pictures] in PictureRow(pictures: pictures) }
    case .mark: host = reuse("mark") { MarkRow() }
    case .day: host = reuse("day") { DayRow() }
    }
    host.alphaValue = entry.id == stoodFor ? 0 : 1
    host.show(entry, layout)
    return host
  }
  private func reuse(_ name: String, _ make: () -> any EntryView) -> RowHost {
    let id = NSUserInterfaceItemIdentifier(name)
    if let known = table.makeView(withIdentifier: id, owner: nil) as? RowHost { return known }
    let host = RowHost(make())
    host.identifier = id
    return host
  }

  private func lose(_ picture: API.MessagePicture) {
    let rows = entries.indices.filter { if case .picture(picture, _) = entries[$0].kind { true } else { false } }
    for row in rows { layout.lose(picture, of: entries[row].id) }
    let anchor = follows ? nil : anchor()
    moving = true
    table.noteHeightOfRows(withIndexesChanged: IndexSet(rows))
    restore(anchor)
    moving = false
  }

  private func toggle(_ id: String) {
    guard let row = entries.firstIndex(where: { $0.id == id }) else { return }
    if layout.expanded.remove(id) == nil { layout.expanded.insert(id) }
    follows = false
    resize(row)
  }
  private func resize(_ row: Int) {
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0
      table.noteHeightOfRows(withIndexesChanged: [row])
      table.reloadData(forRowIndexes: [row], columnIndexes: [0])
    }
  }
  private func regroup(_ id: String) {
    arrangement.toggle(id)
    follows = false
    arrange()
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    guard entries.indices.contains(table.clickedRow) else { return }
    let entry = entries[table.clickedRow]
    guard !entry.text.isEmpty else { return }
    menu.addItem(ClosureItem("Copy Text") {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(entry.text, forType: .string)
    })
    if case .tool(let tool) = entry.kind, let agent = tool.agent, agent.available {
      menu.addItem(ClosureItem("Open Subagent Conversation") { [open] in open(agent) })
    }
    if let message = entry.messageId, conversation.rewinds {
      menu.addItem(ClosureItem("Restore Files to This Message…") { [rewind] in rewind(message) })
    }
  }
}

/// The detail every conversation is shown in, kept between runs.
@MainActor @Observable
final class DetailChoice {
  static let shared = DetailChoice()
  private static let setting = "conversationDetail"
  var detail = UserDefaults.standard.string(forKey: setting).flatMap(Detail.init) ?? .grouped {
    didSet { UserDefaults.standard.set(detail.rawValue, forKey: Self.setting) }
  }
}

/// Lays its content out again whenever the table gives the row another size.
private final class RowHost: NSView {
  let content: any EntryView
  private var shown: (Entry, EntryLayout)?

  init(_ content: any EntryView) {
    self.content = content
    super.init(frame: .zero)
    addSubview(content)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ entry: Entry, _ layout: EntryLayout) {
    shown = (entry, layout)
    needsLayout = true
  }
  override func layout() {
    super.layout()
    content.frame = bounds
    if let shown { content.show(shown.0, layout: shown.1) }
  }
}

final class ClosureItem: NSMenuItem {
  private let run: () -> Void
  init(_ title: String, _ run: @escaping () -> Void) {
    self.run = run
    super.init(title: title, action: #selector(perform as () -> Void), keyEquivalent: "")
    target = self
  }
  required init(coder: NSCoder) { fatalError("Not in a nib") }
  @objc private func perform() { run() }
}
