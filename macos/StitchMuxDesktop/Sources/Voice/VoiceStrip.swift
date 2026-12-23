import AppKit

/// Under a dictated message: the recordings it came from and the pictures taken while speaking.
final class VoiceStrip: NSView {
  private static let line: CGFloat = 20
  private static let tile = NSSize(width: 132, height: 82)
  private static let gap: CGFloat = 8

  private static func columns(_ width: CGFloat) -> Int { max(1, Int((width + gap) / (tile.width + gap))) }
  /// Known from the message alone, so nothing moves when the recording has been read.
  static func height(_ notes: [VoiceNote], width: CGFloat, rows most: Int = .max) -> CGFloat {
    notes.reduce(0) { sum, note in
      let rows = min(most, (note.frames + columns(width) - 1) / columns(width))
      return sum + gap + line + CGFloat(rows) * (tile.height + gap)
    }
  }

  /// The width its pictures want side by side, within `room`.
  static func width(_ notes: [VoiceNote], room: CGFloat) -> CGFloat {
    let side = CGFloat(min(columns(room), notes.map(\.frames).max() ?? 0))
    return min(room, max(250, side * (tile.width + gap) - gap))
  }

  private var notes: [VoiceNote] = []
  override var isFlipped: Bool { true }

  /// At most `rows` lines of pictures under each recording.
  func show(_ notes: [VoiceNote], rows: Int = .max, store: VoiceStore = .shared) {
    if notes != self.notes {
      self.notes = notes
      subviews.forEach { $0.removeFromSuperview() }
      for note in notes {
        addSubview(VoiceLine(note))
        for number in 0..<note.frames { addSubview(VoiceTile(number: number + 1)) }
      }
    }
    var views = subviews[...]
    var y: CGFloat = 0
    let columns = Self.columns(bounds.width)
    for note in notes {
      guard let line = views.popFirst() as? VoiceLine else { return }
      y += Self.gap
      line.frame = NSRect(x: 0, y: y, width: bounds.width, height: Self.line)
      y += Self.line
      let tiles = views.prefix(note.frames).compactMap { $0 as? VoiceTile }
      views = views.dropFirst(note.frames)
      for (index, tile) in tiles.enumerated() {
        tile.isHidden = index / columns >= rows
        tile.frame = NSRect(
          x: CGFloat(index % columns) * (Self.tile.width + Self.gap),
          y: y + Self.gap + CGFloat(index / columns) * (Self.tile.height + Self.gap), width: Self.tile.width, height: Self.tile.height)
      }
      y += CGFloat(min(rows, (note.frames + columns - 1) / columns)) * (Self.tile.height + Self.gap)
      fill(note, line, tiles, store)
    }
  }

  private func fill(_ note: VoiceNote, _ line: VoiceLine, _ tiles: [VoiceTile], _ store: VoiceStore) {
    let state = store.state(note.id) { [weak self, weak line] in
      // The row may show another message by now.
      guard let self, let line, line.superview === self, line.note == note else { return }
      fill(note, line, tiles, store)
    }
    line.show(state)
    guard case .ready(let recording) = state else {
      if case .failed = state { tiles.forEach { $0.show(nil, store) } }
      return
    }
    for tile in tiles { tile.show(recording.frames.first { $0.number == tile.number }, store) }
  }

  /// Opens the picture a mark in the text speaks about.
  static func open(_ number: Int?, of note: String, store: VoiceStore = .shared) {
    guard case .ready(let recording) = store.state(note, ready: {}) else { return NSSound.beep() }
    let file = number.flatMap { number in recording.frames.first { $0.number == number }?.file } ?? (number == nil ? recording.video : nil)
    if let file { NSWorkspace.shared.open(file) } else { NSSound.beep() }
  }
}

/// The recording itself: when, how long, and a click that opens it in Gecko Voice.
private final class VoiceLine: NSView {
  /// The icon of Gecko Voice, from the app that would open the recording.
  private static let mark: NSImage = {
    guard let app = URL(string: "geckovoice://recording").flatMap(NSWorkspace.shared.urlForApplication(toOpen:)) else {
      return NSImage(systemSymbolName: "waveform", accessibilityDescription: nil) ?? NSImage()
    }
    return NSWorkspace.shared.icon(forFile: app.path)
  }()
  let note: VoiceNote
  private let icon = NSImageView(image: VoiceLine.mark)
  private let label = NSTextField(labelWithString: "")
  private var labelWidth: CGFloat = 0

  init(_ note: VoiceNote) {
    self.note = note
    super.init(frame: .zero)
    icon.imageScaling = .scaleProportionallyUpOrDown
    // Only the symbol that stands for a missing icon takes them.
    icon.symbolConfiguration = .init(pointSize: 11, weight: .semibold)
    icon.contentTintColor = Palette.accent
    label.lineBreakMode = .byTruncatingTail
    [icon, label].forEach(addSubview)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ state: VoiceStore.State) {
    var facts: [String] = []
    switch state {
    case .loading: break
    case .failed(let reason): facts.append(reason)
    case .ready(let recording):
      if let seconds = recording.seconds { facts.append(Duration.seconds(seconds).formatted(.time(pattern: .minuteSecond))) }
      if let date = recording.date { facts.append(Time.stamp(date)) }
      if recording.video != nil || note.hasVideo { facts.append("screen video") }
    }
    let text = NSMutableAttributedString(string: "Voice", attributes: [
      .font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: NSColor.secondaryLabelColor])
    text.append(NSAttributedString(string: "  " + (facts + [""]).joined(separator: " · "), attributes: [
      .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular), .foregroundColor: NSColor.secondaryLabelColor]))
    text.append(NSAttributedString(string: note.id, attributes: [
      .font: NSFont.monospacedSystemFont(ofSize: 10.5, weight: .regular), .foregroundColor: NSColor.tertiaryLabelColor]))
    let oneLine = NSMutableParagraphStyle()
    oneLine.lineBreakMode = .byTruncatingTail
    text.addAttribute(.paragraphStyle, value: oneLine, range: NSRange(location: 0, length: text.length))
    label.attributedStringValue = text
    // Measured here: a label that is resized while its view is being laid out asks for one more layout, forever.
    labelWidth = ceil(text.size().width) + 5
    needsLayout = true
    toolTip = "Open in Gecko Voice"
    setAccessibilityLabel("Open the voice recording")
  }
  override func layout() {
    super.layout()
    icon.frame = NSRect(x: 0, y: 2, width: 16, height: 16)
    label.frame = NSRect(x: 21, y: 2, width: min(labelWidth, max(0, bounds.width - 21)), height: 16)
  }

  private var isLink: Bool { note.link.flatMap(NSWorkspace.shared.urlForApplication(toOpen:)) != nil }
  override func hitTest(_ point: NSPoint) -> NSView? {
    let inside = convert(point, from: superview)
    return NSRect(x: 0, y: 0, width: label.frame.maxX, height: bounds.height).contains(inside) ? self : nil
  }
  override func mouseDown(with event: NSEvent) { if !accessibilityPerformPress() { NSSound.beep() } }
  override func resetCursorRects() { addCursorRect(NSRect(x: 0, y: 0, width: label.frame.maxX, height: bounds.height), cursor: .pointingHand) }
  override func accessibilityPerformPress() -> Bool {
    guard isLink, let link = note.link else { return false }
    return NSWorkspace.shared.open(link)
  }
  override func accessibilityRole() -> NSAccessibility.Role? { .link }
  override func isAccessibilityElement() -> Bool { true }
}

/// One picture, under the number its mark has in the text.
private final class VoiceTile: NSView {
  let number: Int
  private var frameFile: VoiceStore.Frame?
  private var isMissing = false
  private let picture = CALayer()
  private let badge = NSImageView()
  private let shimmer = Shimmer()

  init(number: Int) {
    self.number = number
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 6
    layer?.masksToBounds = true
    layer?.borderWidth = 1
    picture.contentsGravity = .resizeAspectFill
    layer?.addSublayer(picture)
    badge.image = VoiceMark.image(number)
    [shimmer, badge].forEach(addSubview)
    setAccessibilityLabel("Picture \(number)")
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ frame: VoiceStore.Frame?, _ store: VoiceStore) {
    frameFile = frame
    guard let frame else {
      isMissing = true
      shimmer.isHidden = true
      toolTip = "This picture is not on this Mac"
      return
    }
    toolTip = "Taken at \(Duration.seconds(frame.seconds).formatted(.time(pattern: .minuteSecond)))"
    Task { [weak self] in
      let image = await store.thumbnail(frame.file)
      guard let self, frameFile?.file == frame.file else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      picture.contents = image
      shimmer.isHidden = true
      CATransaction.commit()
    }
  }
  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() {
    layer?.backgroundColor = NSColor.quaternarySystemFill.cgColor
    layer?.borderColor = NSColor.separatorColor.cgColor
  }
  override func layout() {
    super.layout()
    picture.frame = bounds
    shimmer.frame = bounds
    badge.frame = NSRect(x: 5, y: 5, width: 17, height: 17)
  }

  override func hitTest(_ point: NSPoint) -> NSView? { !isHidden && frame.contains(point) ? self : nil }
  override func mouseDown(with event: NSEvent) { if !accessibilityPerformPress() { NSSound.beep() } }
  override func resetCursorRects() { if frameFile != nil { addCursorRect(bounds, cursor: .pointingHand) } }
  override func accessibilityPerformPress() -> Bool { frameFile.map { NSWorkspace.shared.open($0.file) } ?? false }
  override func accessibilityRole() -> NSAccessibility.Role? { .image }
  override func isAccessibilityElement() -> Bool { true }
}

/// The number of a picture, the same in the text and on the picture.
@MainActor
enum VoiceMark {
  static let scheme = "stitchmux-voice"
  private static var drawn: [String: NSImage] = [:]

  static func image(_ number: Int?) -> NSImage {
    let name = number.map(String.init) ?? "▶"
    if let image = drawn[name] { return image }
    let side: CGFloat = 17
    let image = NSImage(size: NSSize(width: side, height: side), flipped: false) { bounds in
      Palette.accent.setFill()
      NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 5, yRadius: 5).fill()
      let text = NSAttributedString(string: name, attributes: [
        .font: NSFont.monospacedDigitSystemFont(ofSize: name.count > 2 ? 8 : 10, weight: .bold), .foregroundColor: NSColor.white])
      let size = text.size()
      text.draw(at: NSPoint(x: (side - size.width) / 2, y: (side - size.height) / 2))
      return true
    }
    drawn[name] = image
    return image
  }

  /// What was said, with a number in place of every mark.
  static func text(_ spoken: VoiceNote.Spoken) -> NSAttributedString {
    let result = NSMutableAttributedString()
    for part in spoken.parts {
      switch part {
      case .text(let text): result.append(Markdown.plain(text))
      case .mark(_, let number, let note):
        let attachment = NSTextAttachment()
        attachment.image = image(number)
        attachment.bounds = NSRect(x: 0, y: -4, width: 17, height: 17)
        let mark = NSMutableAttributedString(attachment: attachment)
        let whole = NSRange(location: 0, length: mark.length)
        mark.addAttributes(Markdown.plain(" ").attributes(at: 0, effectiveRange: nil), range: whole)
        if let link = URL(string: "\(scheme)://\(note)/\(number.map(String.init) ?? "video")") { mark.addAttribute(.link, value: link, range: whole) }
        result.append(mark)
      }
    }
    return result
  }
}
