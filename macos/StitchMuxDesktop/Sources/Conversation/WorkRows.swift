import AppKit
import SwiftUI

/// Several steps in one line, or what the agent does now. A click opens the steps under it.
final class WorkRow: NSView, EntryView {
  private let pictures: PictureStore
  private let mark = ActivityMark()
  private let words = NSTextField(labelWithString: "")
  private let counts = NSTextField(labelWithString: "")
  private let clock = NSTextField(labelWithString: "")
  private let chevron = NSImageView()
  private let tip = RowTip()
  private var thumbs: [Thumb] = []
  private var since: Date?
  private var timer: Timer?
  private var isOver = false { didSet { if isOver != oldValue { words.textColor = isOver && opens ? .labelColor : .secondaryLabelColor } } }
  private var opens = false
  private var reach: CGFloat = 0
  var toggle: () -> Void = {}

  init(pictures: PictureStore) {
    self.pictures = pictures
    super.init(frame: .zero)
    for label in [words, counts, clock] { label.lineBreakMode = .byTruncatingTail }
    words.font = Markdown.body
    clock.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    clock.textColor = .tertiaryLabelColor
    chevron.symbolConfiguration = .init(pointSize: 9, weight: .semibold)
    chevron.contentTintColor = .tertiaryLabelColor
    [mark, words, counts, clock, chevron].forEach(addSubview)
    addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ entry: Entry, layout: EntryLayout) {
    let content = EntryLayout.content(bounds.width)
    var group: StepGroup?
    var activity: Activity?
    switch entry.kind {
    case .steps(let steps): (group, activity) = (steps, steps.activity)
    case .activity(let now): activity = now
    default: break
    }
    opens = group != nil
    since = activity?.since
    mark.isHidden = activity == nil
    let files = activity == nil ? group?.files ?? [] : []
    words.stringValue = activity?.words ?? group?.summary ?? ""
    words.textColor = isOver && opens ? .labelColor : .secondaryLabelColor
    counts.attributedStringValue = LineCounts.text(added: files.added, removed: files.removed, size: 13)
    counts.isHidden = counts.attributedStringValue.length == 0
    clock.isHidden = since == nil
    chevron.isHidden = !opens
    chevron.image = NSImage(systemSymbolName: group?.isOpen == true ? "chevron.down" : "chevron.right", accessibilityDescription: nil)

    let middle = bounds.midY
    let shown = Array((activity == nil ? group?.pictures ?? [] : []).prefix(content.width < 360 ? 1 : 3))
    if thumbs.count != shown.count {
      thumbs.forEach { $0.removeFromSuperview() }
      thumbs = shown.map { _ in Thumb(pictures: pictures) }
      thumbs.forEach(addSubview)
    }
    let strip = shown.isEmpty ? 0 : CGFloat(shown.count) * (Thumb.size.width + 5) + 8
    var x = content.x
    if activity != nil {
      mark.frame = NSRect(x: x, y: middle - 6, width: 12, height: 12)
      x += 22
    }
    updateClock()
    let count = counts.isHidden ? 0 : ceil(counts.intrinsicContentSize.width) + 8
    let time = clock.isHidden ? 0 : ceil(clock.intrinsicContentSize.width) + 14
    // A label keeps two points empty at each side of its text.
    let wanted = ceil(words.attributedStringValue.size().width) + 5
    let width = min(wanted, max(30, content.x + content.width - x - strip - count - time - (opens ? 18 : 0)))
    words.frame = NSRect(x: x - 2, y: middle - 8.5, width: width, height: 17)
    x += width
    if count > 0 { counts.frame = NSRect(x: x + 6, y: middle - 8.5, width: count, height: 17); x += count }
    if time > 0 { clock.frame = NSRect(x: x + 6, y: middle - 8.5, width: time, height: 17); x += time - 6 }
    if opens { chevron.frame = NSRect(x: x + 6, y: middle - 6, width: 12, height: 12); x += 18 }
    reach = x
    x += 8
    for (thumb, picture) in zip(thumbs, shown) {
      thumb.frame = NSRect(origin: NSPoint(x: x, y: middle - Thumb.size.height / 2), size: Thumb.size)
      thumb.show(picture)
      x += Thumb.size.width + 5
    }
    setAccessibilityLabel([words.stringValue, counts.isHidden ? "" : counts.stringValue, clock.isHidden ? "" : clock.stringValue].filter { !$0.isEmpty }.joined(separator: ", "))
    tip.show(entry.date.map { Time.stamp($0) }, on: self)
    window?.invalidateCursorRects(for: self)
  }

  // MARK: The clock runs only in a row that is shown.

  private func updateClock() {
    if let since { clock.stringValue = Time.running(Date.now.timeIntervalSince(since)) }
    if since == nil || window == nil {
      timer?.invalidate()
      timer = nil
    } else if timer == nil {
      let next = Timer(timeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
      next.tolerance = 0.1
      RunLoop.main.add(next, forMode: .common)
      timer = next
    }
  }
  private func tick() {
    guard let since else { return updateClock() }
    let before = clock.stringValue.count
    clock.stringValue = Time.running(Date.now.timeIntervalSince(since))
    // One more digit needs more room; the same number of them does not.
    if clock.stringValue.count != before { superview?.needsLayout = true }
  }
  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    updateClock()
  }

  // MARK: Opening

  private var button: NSRect { opens ? NSRect(x: 0, y: 0, width: reach, height: bounds.height) : .zero }
  override func mouseMoved(with event: NSEvent) { isOver = button.contains(convert(event.locationInWindow, from: nil)) }
  override func mouseExited(with event: NSEvent) { isOver = false }
  override func resetCursorRects() { if opens { addCursorRect(button, cursor: .pointingHand) } }
  override func mouseDown(with event: NSEvent) {
    guard button.contains(convert(event.locationInWindow, from: nil)) else { return super.mouseDown(with: event) }
    toggle()
  }
  override func hitTest(_ point: NSPoint) -> NSView? { button.contains(convert(point, from: superview)) ? self : super.hitTest(point) }
  override func accessibilityPerformPress() -> Bool {
    if opens { toggle() }
    return opens
  }
  override func accessibilityRole() -> NSAccessibility.Role? { opens ? .button : .staticText }
  override func isAccessibilityElement() -> Bool { true }
}

/// A picture the steps looked at, small. A click opens it whole.
private final class Thumb: NSView {
  static let size = NSSize(width: 38, height: 22)
  private let pictures: PictureStore
  private let image = CALayer()
  private let shimmer = Shimmer()
  private var picture: API.MessagePicture?

  init(pictures: PictureStore) {
    self.pictures = pictures
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 4
    layer?.masksToBounds = true
    layer?.borderWidth = 0.5
    image.contentsGravity = .resizeAspectFill
    layer?.addSublayer(image)
    addSubview(shimmer)
  }
  required init?(coder: NSCoder) { nil }
  override func updateLayer() {
    layer?.borderColor = NSColor.separatorColor.cgColor
    layer?.backgroundColor = Palette.code.cgColor
  }
  override var wantsUpdateLayer: Bool { true }
  override func layout() {
    super.layout()
    image.frame = bounds
    shimmer.frame = bounds
  }
  func show(_ picture: API.MessagePicture) {
    if picture == self.picture, image.contents != nil { return }
    self.picture = picture
    image.contents = nil
    fill()
  }
  private func fill() {
    guard let picture else { return }
    let state = pictures.state(picture) { [weak self] in if self?.picture == picture { self?.fill() } }
    if case .loading = state { shimmer.isHidden = false } else { shimmer.isHidden = true }
    if case .ready(let ready, _) = state { image.contents = pictures.small(ready, for: picture) }
  }
  override func mouseDown(with event: NSEvent) { if !accessibilityPerformPress() { NSSound.beep() } }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
  override func accessibilityPerformPress() -> Bool { picture.map(pictures.open) ?? false }
  override func accessibilityRole() -> NSAccessibility.Role? { .image }
  override func accessibilityLabel() -> String? { "Picture" }
  override func isAccessibilityElement() -> Bool { true }
}

@MainActor
enum LineCounts {
  static func text(added: Int64?, removed: Int64?, size: CGFloat) -> NSAttributedString {
    let result = NSMutableAttributedString()
    let font = NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular)
    func part(_ sign: String, _ value: Int64?, _ color: NSColor) {
      guard let value, value > 0 else { return }
      result.append(NSAttributedString(string: (result.length > 0 ? " " : "") + sign + value.formatted(), attributes: [.font: font, .foregroundColor: color]))
    }
    part("+", added, .systemGreen)
    part("−", removed, .systemRed)
    return result
  }
}

/// The files a finished turn changed, the first few by name.
final class ChangesRow: NSView, EntryView {
  private static let head: CGFloat = 34
  private static let line: CGFloat = 26
  private static let few = 3
  /// A list longer than this is read elsewhere.
  private static let many = 200
  private var changes = TurnChanges(files: [])
  private var card = NSRect.zero
  var toggle: () -> Void = {}
  /// Nil when the files are on another machine.
  var open: ((ChangedFile) -> Void)?

  private static func lines(_ changes: TurnChanges) -> (files: Int, more: Bool) {
    let all = changes.files.count
    return all <= few + 1 ? (all, false) : (changes.isOpen ? min(all, many) : few, true)
  }
  static func height(_ changes: TurnChanges) -> CGFloat {
    let (files, more) = lines(changes)
    return head + CGFloat(files + (more ? 1 : 0)) * line + 8 + 20
  }

  override var isFlipped: Bool { true }

  func show(_ entry: Entry, layout: EntryLayout) {
    guard case .changes(let changes) = entry.kind else { return }
    self.changes = changes
    let content = EntryLayout.content(bounds.width)
    card = NSRect(x: content.x, y: 10, width: content.width, height: bounds.height - 20)
    setAccessibilityLabel("\(title), \(changes.files.prefix(Self.lines(changes).files).map(\.name).joined(separator: ", "))")
    window?.invalidateCursorRects(for: self)
    needsDisplay = true
  }
  private var title: String { "Changed \(Amount.count(changes.files.count, "file"))" }

  override func draw(_ dirtyRect: NSRect) {
    let path = NSBezierPath(roundedRect: card.insetBy(dx: 0.5, dy: 0.5), xRadius: 9, yRadius: 9)
    NSColor.separatorColor.setStroke()
    path.stroke()
    NSColor.separatorColor.setFill()
    NSRect(x: card.minX, y: card.minY + Self.head, width: card.width, height: 1).fill()
    let style = NSMutableParagraphStyle()
    style.lineBreakMode = .byTruncatingTail
    func text(_ words: String, _ color: NSColor, size: CGFloat = 13) -> NSAttributedString {
      NSAttributedString(string: words, attributes: [.font: NSFont.systemFont(ofSize: size), .foregroundColor: color, .paragraphStyle: style])
    }
    let inner = card.insetBy(dx: 14, dy: 0)
    let heading = NSMutableAttributedString(attributedString: text(title, .labelColor))
    let counts = LineCounts.text(added: changes.files.added, removed: changes.files.removed, size: 13)
    if counts.length > 0 {
      heading.append(text("  ", .labelColor))
      heading.append(counts)
    }
    heading.draw(in: NSRect(x: inner.minX, y: card.minY + 9, width: inner.width, height: 17))
    let (files, more) = Self.lines(changes)
    for (index, file) in changes.files.prefix(files).enumerated() {
      let y = row(index)
      guard dirtyRect.intersects(NSRect(x: 0, y: y, width: bounds.width, height: Self.line)) else { continue }
      if let icon = NSImage(systemSymbolName: Self.symbol(file), accessibilityDescription: nil)?
        .withSymbolConfiguration(.init(pointSize: 11, weight: .regular).applying(.init(paletteColors: [.secondaryLabelColor]))) {
        icon.draw(in: NSRect(x: inner.minX + (15 - icon.size.width) / 2, y: y + (Self.line - icon.size.height) / 2, width: icon.size.width, height: icon.size.height),
                  from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
      }
      let side = NSMutableAttributedString(attributedString: LineCounts.text(added: file.added, removed: file.removed, size: 11.5))
      if file.change == .created { side.append(text(side.length > 0 ? "  A" : "A", .systemGreen, size: 11.5)) }
      if file.change == .deleted { side.append(text(side.length > 0 ? "  D" : "D", .systemRed, size: 11.5)) }
      let width = ceil(side.size().width)
      side.draw(at: NSPoint(x: inner.maxX - width, y: y + 6))
      let name = NSMutableAttributedString(attributedString: text(file.name, .labelColor))
      let folder = shortPath((file.path as NSString).deletingLastPathComponent)
      if !folder.isEmpty { name.append(text("  \(folder.split(separator: "/").suffix(2).joined(separator: "/"))", .tertiaryLabelColor, size: 11.5)) }
      name.draw(in: NSRect(x: inner.minX + 24, y: y + 5, width: max(20, inner.width - 24 - width - 12), height: 17))
    }
    if more {
      let left = changes.files.count - files
      let words = !changes.isOpen ? "Show \(left.formatted()) more" : left > 0 ? "Show less · \(left.formatted()) more not listed" : "Show less"
      text(words, .secondaryLabelColor).draw(in: NSRect(x: inner.minX + 24, y: row(files) + 5, width: inner.width - 24, height: 17))
    }
  }
  private static func symbol(_ file: ChangedFile) -> String {
    switch (file.path as NSString).pathExtension.lowercased() {
    case "png", "jpg", "jpeg", "gif", "webp", "svg", "icns", "heic": "photo"
    case "md", "txt", "mdx": "doc.text"
    case "mp4", "mov", "webm": "film"
    case "mp3", "wav", "ogg", "m4a": "waveform"
    default: "doc"
    }
  }

  private func row(_ index: Int) -> CGFloat { card.minY + Self.head + 4 + CGFloat(index) * Self.line }
  private func index(_ event: NSEvent) -> Int? {
    let point = convert(event.locationInWindow, from: nil)
    guard card.contains(point), point.y >= row(0) else { return nil }
    return Int((point.y - row(0)) / Self.line)
  }
  override func mouseDown(with event: NSEvent) {
    let (files, more) = Self.lines(changes)
    guard let index = index(event) else { return super.mouseDown(with: event) }
    if index < files { open?(changes.files[index]) } else if more, index == files { toggle() }
  }
  override func resetCursorRects() {
    let (files, more) = Self.lines(changes)
    if open != nil { addCursorRect(NSRect(x: card.minX, y: row(0), width: card.width, height: CGFloat(files) * Self.line), cursor: .pointingHand) }
    if more { addCursorRect(NSRect(x: card.minX, y: row(files), width: card.width, height: Self.line), cursor: .pointingHand) }
  }
  override func accessibilityPerformPress() -> Bool {
    toggle()
    return true
  }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
  override func isAccessibilityElement() -> Bool { true }
}
