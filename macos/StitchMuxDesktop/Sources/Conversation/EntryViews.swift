import AppKit

/// Text of one message: selectable, never editable, sized by its row.
final class MessageText: NSTextView {
  private let kit: TextKit

  init() {
    kit = TextKit()
    super.init(frame: .zero, textContainer: kit.container)
    isEditable = false
    isSelectable = true
    drawsBackground = false
    textContainerInset = .zero
    isVerticallyResizable = false
    isHorizontallyResizable = false
    linkTextAttributes = [.foregroundColor: Palette.accent, .cursor: NSCursor.pointingHand]
  }
  required init?(coder: NSCoder) { nil }

  func show(_ text: NSAttributedString, frame: NSRect) {
    self.frame = frame.insetBy(dx: -CodeLayout.edge, dy: 0)
    kit.container.size = NSSize(width: self.frame.width, height: .greatestFiniteMagnitude)
    if !kit.storage.isEqual(to: text) {
      setSelectedRange(NSRange(location: 0, length: 0))
      kit.storage.setAttributedString(text)
    }
  }
  override func clicked(onLink link: Any, at index: Int) {
    if let url = link as? URL, url.scheme == VoiceMark.scheme {
      return VoiceStrip.open(Int(url.lastPathComponent), of: url.host() ?? "")
    }
    super.clicked(onLink: link, at: index)
  }
  /// The conversation scrolls, not the message.
  override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }
}

@MainActor
protocol EntryView: NSView {
  func show(_ entry: Entry, layout: EntryLayout)
}

/// The tooltip of a row. AppKit shows one through whatever lies over the view, and the composer does:
/// words are given only where the row itself is under the pointer.
@MainActor final class RowTip: NSObject, NSViewToolTipOwner {
  private var words = ""
  func show(_ words: String?, on view: NSView) {
    view.removeAllToolTips()
    self.words = words ?? ""
    if words != nil { view.addToolTip(view.bounds, owner: self, userData: nil) }
  }
  func view(_ view: NSView, stringForToolTip tag: NSView.ToolTipTag, point: NSPoint, userData data: UnsafeMutableRawPointer?) -> String {
    Self.isOnTop(view, at: point) ? words : ""
  }
  static func isOnTop(_ view: NSView, at point: NSPoint) -> Bool {
    guard let root = view.window?.contentView, let frame = root.superview else { return false }
    return root.hitTest(frame.convert(point, from: view))?.isDescendant(of: view) == true
  }
}

/// A message: what was said to the agent in a card at the right, its answer as plain text.
final class MessageRow: NSView, EntryView {
  private let text = MessageText()
  private let sender = NSTextField(labelWithString: "")
  private let time = NSTextField(labelWithString: "")
  private let fade = Fade()
  private let tip = RowTip()
  private let more = NSButton()
  private var voice: VoiceStrip?
  private var tint: NSColor?
  private var card = NSRect.zero
  var toggle: () -> Void = {}

  init() {
    super.init(frame: .zero)
    sender.lineBreakMode = .byTruncatingTail
    time.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
    time.textColor = .tertiaryLabelColor
    time.alphaValue = 0
    text.clipsToBounds = true
    more.isBordered = false
    more.font = .systemFont(ofSize: 12, weight: .medium)
    more.contentTintColor = .secondaryLabelColor
    more.alignment = .left
    more.target = self
    more.action = #selector(press)
    [text, fade, sender, time, more].forEach(addSubview)
    addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }
  @objc private func press() { toggle() }

  func show(_ entry: Entry, layout: EntryLayout) {
    let content = EntryLayout.content(bounds.width)
    needsDisplay = true
    guard case .user(let badge, _) = entry.kind else {
      tint = nil
      alphaValue = 1
      [voice, sender, time, fade, more].forEach { $0?.isHidden = true }
      text.show(layout.text(entry), frame: NSRect(x: content.x, y: 8, width: content.width, height: bounds.height - 16))
      tip.show(entry.date.map { Time.stamp($0) }, on: self)
      return
    }
    tip.show(nil, on: self)
    let size = layout.card(entry, content.width)
    let isLeading = badge.isLeading
    card = NSRect(x: isLeading ? content.x : content.x + content.width - size.width, y: EntryLayout.above, width: size.width, height: size.height)
    let mine = badge.kind == .you
    tint = mine || badge.kind == .human || isLeading ? Palette.mine : Palette.letter
    // Sent, and not in the conversation yet.
    alphaValue = mine && badge.detail != nil ? 0.6 : 1
    let inset = card.insetBy(dx: EntryLayout.bubble.width, dy: EntryLayout.bubble.height)

    sender.isHidden = mine
    if !mine {
      let title = badge.title
      sender.attributedStringValue = title
      sender.lineBreakMode = .byTruncatingTail
      sender.toolTip = badge.said
      sender.frame = NSRect(x: inset.minX - 2, y: inset.minY - 1, width: inset.width + 4, height: 16)
    }
    text.show(layout.text(entry), frame: NSRect(x: inset.minX, y: inset.minY + size.header, width: inset.width, height: size.text))

    let isFaded = size.isCut && size.text == EntryLayout.cut
    fade.isHidden = !isFaded
    if isFaded, let tint {
      fade.color = tint
      fade.frame = NSRect(x: inset.minX, y: text.frame.maxY - 46, width: inset.width, height: 46)
    }
    more.isHidden = !size.isLong
    if size.isLong {
      more.title = size.isCut ? "Show more" : "Show less"
      more.sizeToFit()
      more.frame = NSRect(x: inset.minX, y: text.frame.maxY + 6, width: more.frame.width, height: 18)
    }
    let notes = layout.voice(entry)?.notes ?? []
    voice?.isHidden = notes.isEmpty
    if !notes.isEmpty {
      let view = voice ?? VoiceStrip()
      if voice == nil {
        voice = view
        addSubview(view)
      }
      view.frame = NSRect(x: inset.minX, y: inset.maxY - size.strip, width: inset.width, height: size.strip)
      view.show(notes, rows: size.isCut ? 1 : .max)
    }

    // The clock stands beside the card while the pointer is over the message.
    time.stringValue = entry.date.map { Time.stamp($0) } ?? ""
    time.sizeToFit()
    time.isHidden = content.width - card.width < time.frame.width + 8 && (isLeading || card.minX < time.frame.width + 12)
    time.setFrameOrigin(NSPoint(x: isLeading ? card.maxX + 8 : card.minX - time.frame.width - 8, y: card.maxY - 18))
  }

  override func mouseEntered(with event: NSEvent) { time.animator().alphaValue = 1 }
  override func mouseExited(with event: NSEvent) { time.animator().alphaValue = 0 }

  override func draw(_ dirtyRect: NSRect) {
    guard let tint else { return }
    tint.setFill()
    NSBezierPath(roundedRect: card, xRadius: 12, yRadius: 12).fill()
  }
}

extension Entry.Badge {
  /// The same in words, for who cannot see the pictures or wants the whole of it.
  var said: String {
    [address != nil && kind != .routed ? "Letter from \(address ?? label)" : label, writer?.project, task, detail].compactMap { $0 }.joined(separator: " · ")
  }
  /// Who wrote, and about what, over the words of the message.
  @MainActor var title: NSAttributedString {
    let title = NSMutableAttributedString()
    func show(_ image: NSImage?, _ size: CGFloat, _ y: CGFloat) {
      guard let image else { return }
      let picture = NSTextAttachment()
      picture.image = image
      picture.bounds = NSRect(x: 0, y: y, width: size, height: size)
      title.append(NSAttributedString(attachment: picture))
      title.append(NSAttributedString(string: " ", attributes: [.font: NSFont.systemFont(ofSize: 11)]))
    }
    if let writer, let project = writer.project { show(ProjectIcon.inline(project, face: writer.face, size: 14), 14, -3) }
    if let agent = writer?.agent ?? agent { show(AgentIcon.inline(agent, size: 12), 12, -2) }
    title.append(NSAttributedString(string: kind == .letter || kind == .unverified ? writer?.name ?? label : label, attributes: [
      .font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: kind == .unverified ? NSColor.systemOrange : .labelColor]))
    let more = [kind == .routed ? nil : writer?.place, task, detail].compactMap { $0 }.joined(separator: " · ")
    if !more.isEmpty {
      title.append(NSAttributedString(string: "  \(more)", attributes: [
        .font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor]))
    }
    let style = NSMutableParagraphStyle()
    style.lineBreakMode = .byTruncatingTail
    title.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: title.length))
    return title
  }
}

/// The end of a message that goes on: its last lines sink into the card.
private final class Fade: NSView {
  var color = NSColor.clear { didSet { needsDisplay = true } }
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override func draw(_ dirtyRect: NSRect) { NSGradient(starting: color.withAlphaComponent(0), ending: color)?.draw(in: bounds, angle: 90) }
}

/// A step on the way: a tool call, a thought or a note. One line that opens to show the rest.
final class StepRow: NSView, EntryView {
  private let icon = NSImageView()
  private let line = NSTextField(labelWithString: "")
  private let result = NSTextField(labelWithString: "")
  private let details = MessageText()
  private var open = false
  private var content: (x: CGFloat, width: CGFloat) = (0, 0)
  private var isNested = false
  var toggle: () -> Void = {}

  init() {
    super.init(frame: .zero)
    icon.symbolConfiguration = .init(pointSize: 10.5, weight: .medium)
    line.lineBreakMode = .byTruncatingTail
    result.lineBreakMode = .byTruncatingTail
    result.alignment = .right
    result.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
    [icon, line, result, details].forEach(addSubview)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ entry: Entry, layout: EntryLayout) {
    open = layout.expanded.contains(entry.id)
    isNested = entry.isNested
    content = EntryLayout.content(entry, bounds.width)
    var (symbol, title, rest, outcome) = ("info.circle", "", "", "")
    var color = NSColor.secondaryLabelColor
    switch entry.kind {
    case .tool(let tool):
      let look = ToolLook.of(tool)
      (symbol, title) = (look.symbol, look.title)
      rest = (tool.letters.first?.text ?? tool.request)?.firstLine(limit: 300) ?? ""
      outcome = tool.letters.first.map(LetterWords.outcome) ?? tool.outcome?.firstLine(limit: 60) ?? ""
      switch tool.state {
      case .running: (color, outcome) = (.systemBlue, "running")
      case .failed: (color, symbol) = (.systemRed, "exclamationmark.triangle")
      case .interrupted: (color, outcome) = (.systemOrange, "interrupted")
      case .done: break
      }
    case .reasoning(let text, let streaming):
      (symbol, title, rest) = ("brain", streaming ? "Thinking" : "Thought", text.firstLine(limit: 300) ?? "")
      if streaming { color = .systemBlue }
    case .notice(let text, let isError):
      rest = text.firstLine(limit: 400) ?? text
      if isError { (symbol, color) = ("exclamationmark.triangle", .systemRed) }
    default: break
    }
    icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
    icon.contentTintColor = color
    icon.frame = NSRect(x: content.x, y: 4, width: 16, height: 16)
    result.stringValue = outcome
    result.textColor = color == .secondaryLabelColor ? .tertiaryLabelColor : color
    result.sizeToFit()
    let end = outcome.isEmpty ? 0 : min(result.frame.width, content.width * 0.35)
    result.frame = NSRect(x: content.x + content.width - end, y: 5, width: end, height: 15)
    let text = NSMutableAttributedString(string: title, attributes: [
      .font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.secondaryLabelColor])
    text.append(NSAttributedString(string: title.isEmpty ? rest : "  \(rest)", attributes: [
      .font: NSFont.systemFont(ofSize: 12), .foregroundColor: NSColor.secondaryLabelColor.withAlphaComponent(0.75)]))
    let oneLine = NSMutableParagraphStyle()
    oneLine.lineBreakMode = .byTruncatingTail
    text.addAttribute(.paragraphStyle, value: oneLine, range: NSRange(location: 0, length: text.length))
    line.attributedStringValue = text
    line.lineBreakMode = .byTruncatingTail
    line.frame = NSRect(x: content.x + 24, y: 4, width: content.width - 24 - (end > 0 ? end + 12 : 0), height: 16)
    details.isHidden = !open
    if open {
      details.show(layout.text(entry), frame: NSRect(
        x: content.x + 24, y: EntryLayout.step + 6, width: content.width - 24, height: bounds.height - EntryLayout.step - 14))
    }
    setAccessibilityLabel("\(title) \(rest) \(outcome)")
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    if isNested { Nesting.draw(content.x, bounds) }
    guard open else { return }
    Palette.code.setFill()
    NSBezierPath(roundedRect: NSRect(x: content.x + 12, y: EntryLayout.step, width: content.width - 12, height: bounds.height - EntryLayout.step - 4),
                 xRadius: 7, yRadius: 7).fill()
  }

  override func mouseDown(with event: NSEvent) {
    guard convert(event.locationInWindow, from: nil).y < EntryLayout.step else { return super.mouseDown(with: event) }
    toggle()
  }
  /// The labels on the first line are part of its button.
  override func hitTest(_ point: NSPoint) -> NSView? {
    let inside = convert(point, from: superview)
    return bounds.contains(inside) && inside.y < EntryLayout.step ? self : super.hitTest(point)
  }
  override func accessibilityPerformPress() -> Bool {
    toggle()
    return true
  }
  override func accessibilityRole() -> NSAccessibility.Role? { .button }
  override func isAccessibilityElement() -> Bool { true }
}

/// The line that ties steps to the one they were opened from.
enum Nesting {
  @MainActor static func draw(_ x: CGFloat, _ bounds: NSRect) {
    NSColor.separatorColor.setFill()
    NSRect(x: x - EntryLayout.nesting + 5, y: 0, width: 1, height: bounds.height).fill()
  }
}

final class MarkRow: NSView, EntryView {
  private let label = NSTextField(labelWithString: "")
  init() {
    super.init(frame: .zero)
    label.font = .systemFont(ofSize: 11, weight: .medium)
    label.textColor = .tertiaryLabelColor
    label.alignment = .center
    label.lineBreakMode = .byTruncatingMiddle
    label.autoresizingMask = [.width]
    addSubview(label)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }
  func show(_ entry: Entry, layout: EntryLayout) {
    label.stringValue = entry.text
    label.frame = NSRect(x: 20, y: 12, width: max(20, bounds.width - 40), height: 15)
  }
}

/// The verb and the sign of a tool, whatever runtime it belongs to.
enum ToolLook {
  static func of(_ tool: Entry.Tool) -> (title: String, symbol: String) {
    if let letter = tool.letters.first {
      let more = tool.letters.count - 1
      return ("Letter to \(letter.reader)\(more == 0 ? "" : " and \(more) more")", "envelope")
    }
    return (title(tool), symbol(tool.step.kind))
  }
  private static func title(_ tool: Entry.Tool) -> String {
    guard tool.step.kind == .server, let server = tool.step.subject, let call = tool.name.components(separatedBy: "__").last else { return tool.name }
    return call == server ? server : "\(server) · \(call)"
  }
  static func symbol(_ kind: API.StepKind) -> String {
    switch kind {
    case .edit: "pencil"
    case .plan: "checklist"
    case .agent: "person.2"
    case .web: "globe"
    case .command: "terminal"
    case .search: "magnifyingglass"
    case .read: "doc.text"
    case .question: "questionmark.bubble"
    case .server: "puzzlepiece.extension"
    default: "wrench.and.screwdriver"
    }
  }
}

/// What became of a letter that a step sent.
enum LetterWords {
  static func outcome(_ letter: API.MessageLetter) -> String {
    switch letter.state {
    case .failed: "not sent"
    case let state: state.rawValue.replacingOccurrences(of: "-", with: " ")
    }
  }
}
