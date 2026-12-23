import AppKit

/// The day of what is read: a pill where each day begins, and one that stays under the header while
/// the reader scrolls. The next day pushes that one out as it comes.
struct Days {
  static let height: CGFloat = 24
  /// Free space over a pill, and between two of them.
  static let gap: CGFloat = 8

  struct Mark: Equatable { let row: Int; let date: Date }
  struct Current: Equatable { let mark: Mark; let shift: CGFloat }

  /// The day at a line of the conversation, and how far the next one has pushed it up. `top` is
  /// where the pill of a mark stands. Before the first day there is none.
  static func current(_ marks: [Mark], at line: CGFloat, top: (Mark) -> CGFloat) -> Current? {
    // Tops grow with the rows: the last one above the line is found without asking for all of them.
    var (low, high) = (0, marks.count)
    while low < high {
      let middle = (low + high) / 2
      if top(marks[middle]) <= line { low = middle + 1 } else { high = middle }
    }
    guard low > 0 else { return nil }
    let shift = low < marks.count ? min(0, top(marks[low]) - line - height - gap) : 0
    return Current(mark: marks[low - 1], shift: shift)
  }
}

/// The words of a day in a capsule: of glass while it floats, a quiet one among the messages.
final class DayPill: NSView {
  private let words = DayWords()
  private let floats: Bool

  init(floats: Bool) {
    self.floats = floats
    super.init(frame: .zero)
    words.color = floats ? .labelColor : .secondaryLabelColor
    words.autoresizingMask = [.width, .height]
    guard floats else {
      wantsLayer = true
      layer?.cornerRadius = Days.height / 2
      layer?.cornerCurve = .continuous
      addSubview(words)
      return
    }
    let surface: NSView
    if #available(macOS 26, *) {
      let glass = NSGlassEffectView()
      glass.cornerRadius = Days.height / 2
      glass.contentView = words
      surface = glass
    } else {
      let material = NSVisualEffectView()
      material.material = .popover
      material.blendingMode = .withinWindow
      material.state = .active
      material.wantsLayer = true
      material.layer?.cornerRadius = Days.height / 2
      material.layer?.masksToBounds = true
      material.addSubview(words)
      surface = material
    }
    surface.autoresizingMask = [.width, .height]
    addSubview(surface)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }
  override var wantsUpdateLayer: Bool { !floats }
  override func updateLayer() { layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.06).cgColor }

  /// Says the day, and answers how large that is.
  func show(_ date: Date) -> NSSize {
    words.text = Time.day(date)
    return NSSize(width: ceil(words.line.size().width) + 26, height: Days.height)
  }
}

/// One line in the very middle of its view. A text field does not put it there: it leaves some four
/// points more on the left than on the right.
private final class DayWords: NSView {
  var color = NSColor.labelColor
  var text = "" { didSet { if text != oldValue { needsDisplay = true } } }
  var line: NSAttributedString {
    NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .medium), .foregroundColor: color])
  }
  override var isFlipped: Bool { true }
  override func setFrameSize(_ size: NSSize) {
    super.setFrameSize(size)
    needsDisplay = true
  }
  override func draw(_ dirty: NSRect) {
    let line = line, size = line.size()
    line.draw(at: NSPoint(x: (bounds.width - size.width) / 2, y: ((bounds.height - size.height) / 2).rounded()))
  }
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
  override func accessibilityValue() -> Any? { text }
}

/// Where the floating day moves. Nothing in it can be pressed.
final class Sky: NSView {
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// The row a day begins with.
final class DayRow: NSView, EntryView {
  static let above: CGFloat = 10
  static let height: CGFloat = above + Days.height + 6
  private let pill = DayPill(floats: false)
  init() {
    super.init(frame: .zero)
    addSubview(pill)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }
  func show(_ entry: Entry, layout: EntryLayout) {
    guard case .day(let date) = entry.kind else { return }
    let size = pill.show(date)
    let content = EntryLayout.content(bounds.width)
    pill.frame = NSRect(origin: NSPoint(x: (content.x + (content.width - size.width) / 2).rounded(), y: Self.above), size: size)
  }
}
