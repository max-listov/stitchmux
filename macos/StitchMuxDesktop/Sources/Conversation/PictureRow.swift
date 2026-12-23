import AppKit

/// The pictures of one conversation. The transcript only names them; each is read when its row is shown.
@MainActor
final class PictureStore {
  enum State { case loading, ready(NSImage, Data), failed(String) }
  private let read: @Sendable (API.MessagePicture) async throws -> Data
  private let known: NSCache<NSString, Box> = { let cache = NSCache<NSString, Box>(); cache.countLimit = 40; return cache }()
  private final class Box { var state = State.loading; var waiting: [() -> Void] = [] }

  /// A picture that turned out unreadable needs only a line.
  var failed: (API.MessagePicture) -> Void = { _ in }

  init(read: @escaping @Sendable (API.MessagePicture) async throws -> Data) { self.read = read }

  /// What is known now; `ready` runs once when that was "loading" and stops being so.
  func state(_ picture: API.MessagePicture, ready: @escaping () -> Void) -> State {
    if let reason = picture.unavailable {
      return .failed(reason == .tooLarge ? "The picture is too large to show" : "The picture cannot be read")
    }
    if let box = known.object(forKey: picture.address as NSString) {
      if case .loading = box.state { box.waiting.append(ready) }
      return box.state
    }
    let box = Box()
    box.waiting = [ready]
    known.setObject(box, forKey: picture.address as NSString)
    Task {
      do {
        let data = try await read(picture)
        if let image = NSImage(data: data) { box.state = .ready(image, data) } else { box.state = .failed("The picture cannot be read") }
      } catch { box.state = .failed("The picture cannot be read") }
      let waiting = box.waiting
      box.waiting = []
      if case .failed = box.state { failed(picture) }
      waiting.forEach { $0() }
    }
    return .loading
  }

  private let smallKnown: NSCache<NSString, CGImageBox> = { let cache = NSCache<NSString, CGImageBox>(); cache.countLimit = 300; return cache }()
  private final class CGImageBox { let image: CGImage; init(_ image: CGImage) { self.image = image } }
  /// The same picture for a tile of a line: a layer that holds the whole one would keep all its pixels.
  func small(_ image: NSImage, for picture: API.MessagePicture) -> CGImage? {
    if let box = smallKnown.object(forKey: picture.address as NSString) { return box.image }
    let scale = min(1, 160 / max(1, image.size.width, image.size.height))
    let size = NSSize(width: max(1, image.size.width * scale), height: max(1, image.size.height * scale))
    let tile = NSImage(size: size, flipped: false) { bounds in
      image.draw(in: bounds)
      return true
    }
    guard let drawn = tile.cgImage(forProposedRect: nil, context: nil, hints: [.interpolation: NSImageInterpolation.high]) else { return nil }
    smallKnown.setObject(CGImageBox(drawn), forKey: picture.address as NSString)
    return drawn
  }

  /// Shows the whole picture in the reader's own viewer. False while there is nothing to show.
  func open(_ picture: API.MessagePicture) -> Bool {
    guard case .ready(_, let data) = state(picture, ready: {}) else { return false }
    let kind = picture.mediaType?.split(separator: "/").last.map(String.init) ?? "png"
    let folder = FileManager.default.temporaryDirectory.appending(path: "StitchMux", directoryHint: .isDirectory)
    let place = folder.appending(path: "picture-\(UUID().uuidString.prefix(8)).\(kind == "jpeg" ? "jpg" : kind)")
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try data.write(to: place)
      return NSWorkspace.shared.open(place)
    } catch { return false }
  }
}

/// A picture of the conversation at a fixed height, so its arrival moves nothing. A click opens it whole.
final class PictureRow: NSView, EntryView {
  static let height: CGFloat = 170
  private let pictures: PictureStore
  private let frameView = NSImageView()
  private let note = NSTextField(labelWithString: "")
  private let shimmer = Shimmer(radius: 6)
  private var shown: Entry?
  private var file: API.MessagePicture?

  init(pictures: PictureStore) {
    self.pictures = pictures
    super.init(frame: .zero)
    frameView.imageScaling = .scaleProportionallyDown
    frameView.imageAlignment = .alignTopLeft
    note.font = .systemFont(ofSize: 12)
    note.textColor = .secondaryLabelColor
    [shimmer, frameView, note].forEach(addSubview)
  }
  required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ entry: Entry, layout: EntryLayout) {
    guard case .picture(let picture, let mine) = entry.kind else { return }
    shown = entry
    let content = EntryLayout.content(entry, bounds.width)
    let area = NSRect(x: content.x, y: 7, width: content.width, height: bounds.height - 14)
    let state = pictures.state(picture) { [weak self] in
      guard let self, shown?.id == entry.id else { return }
      show(entry, layout: layout)
    }
    file = nil
    frameView.image = nil
    note.stringValue = ""
    shimmer.isHidden = true
    note.alignment = mine ? .right : .left
    note.frame = NSRect(x: area.minX, y: area.minY, width: area.width, height: 17)
    switch state {
    case .loading:
      // Its proportions are not known yet: the usual ones of a screen.
      let size = NSSize(width: min(area.width, (area.height * 1.6).rounded()), height: area.height)
      shimmer.frame = NSRect(origin: NSPoint(x: mine ? area.maxX - size.width : area.minX, y: area.minY), size: size)
      shimmer.isHidden = false
    case .failed(let reason): note.stringValue = reason
    case .ready(let image, _):
      file = picture
      frameView.image = image
      let scale = min(1, area.height / max(1, image.size.height), area.width / max(1, image.size.width))
      let size = NSSize(width: image.size.width * scale, height: image.size.height * scale)
      frameView.frame = NSRect(origin: NSPoint(x: mine ? area.maxX - size.width : area.minX, y: area.minY), size: size)
      frameView.imageScaling = .scaleProportionallyUpOrDown
      frameView.wantsLayer = true
      frameView.layer?.cornerRadius = 6
      frameView.layer?.masksToBounds = true
    }
    setAccessibilityLabel(file != nil ? "Picture" : shimmer.isHidden ? note.stringValue : "Reading the picture")
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    if let shown, shown.isNested { Nesting.draw(EntryLayout.content(shown, bounds.width).x, bounds) }
  }

  override func mouseDown(with event: NSEvent) {
    guard file != nil, frameView.frame.contains(convert(event.locationInWindow, from: nil)) else { return super.mouseDown(with: event) }
    if !accessibilityPerformPress() { NSSound.beep() }
  }
  override func resetCursorRects() { if file != nil { addCursorRect(frameView.frame, cursor: .pointingHand) } }
  override func accessibilityPerformPress() -> Bool { file.map(pictures.open) ?? false }
  override func accessibilityRole() -> NSAccessibility.Role? { .image }
  override func isAccessibilityElement() -> Bool { true }
}
