import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The field a message is written in. It grows with the text up to a third of the window.
struct ComposerText: NSViewRepresentable {
  @Binding var text: String
  let placeholder: String
  let acceptsImages: Bool
  let send: (_ now: Bool) -> Void
  let paste: ([Conversation.Picture]) -> Void
  /// Moves in the list of suggestions, or accepts one. False when there is no list.
  let suggest: (Suggestion) -> Bool
  enum Suggestion { case up, down, accept, dismiss }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeNSView(context: Context) -> ComposerScroll {
    let scroll = ComposerScroll()
    scroll.field.delegate = context.coordinator
    scroll.field.owner = context.coordinator
    return scroll
  }

  func updateNSView(_ scroll: ComposerScroll, context: Context) {
    context.coordinator.parent = self
    let field = scroll.field
    if field.string != text {
      field.string = text
      field.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
      scroll.invalidateIntrinsicContentSize()
    }
    if field.placeholder != placeholder {
      field.placeholder = placeholder
      field.needsDisplay = true
    }
  }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: ComposerScroll, context: Context) -> CGSize? {
    guard let width = proposal.width, width.isFinite, width > 40 else { return nil }
    return CGSize(width: width, height: nsView.height(width))
  }

  @MainActor
  final class Coordinator: NSObject, NSTextViewDelegate {
    var parent: ComposerText
    init(_ parent: ComposerText) { self.parent = parent }

    func textDidChange(_ notification: Notification) {
      guard let field = notification.object as? ComposerField else { return }
      parent.text = field.string
      field.enclosingScrollView?.invalidateIntrinsicContentSize()
    }

    func textView(_ view: NSTextView, doCommandBy command: Selector) -> Bool {
      switch command {
      case #selector(NSResponder.insertNewline):
        // An input method confirms its candidate with the same key.
        if view.hasMarkedText() { return false }
        if parent.suggest(.accept) { return true }
        parent.send(false)
        return true
      case #selector(NSResponder.insertTab): return parent.suggest(.accept)
      case #selector(NSResponder.moveUp): return parent.suggest(.up)
      case #selector(NSResponder.moveDown): return parent.suggest(.down)
      case #selector(NSResponder.cancelOperation): return parent.suggest(.dismiss)
      default: return false
      }
    }
  }
}

final class ComposerScroll: NSScrollView {
  let field = ComposerField(frame: .zero)

  init() {
    super.init(frame: .zero)
    drawsBackground = false
    hasVerticalScroller = true
    autohidesScrollers = true
    field.isRichText = false
    field.allowsUndo = true
    field.font = Markdown.body
    field.textColor = .labelColor
    field.drawsBackground = false
    field.textContainerInset = NSSize(width: 0, height: 4)
    field.textContainer?.lineFragmentPadding = 0
    field.isAutomaticQuoteSubstitutionEnabled = false
    field.isAutomaticDashSubstitutionEnabled = false
    field.isAutomaticTextReplacementEnabled = false
    field.isVerticallyResizable = true
    field.autoresizingMask = [.width]
    field.setAccessibilityLabel("Message")
    documentView = field
  }
  required init?(coder: NSCoder) { nil }

  func height(_ width: CGFloat) -> CGFloat {
    guard let manager = field.layoutManager, let container = field.textContainer else { return 25 }
    if field.frame.width != width { field.setFrameSize(NSSize(width: width, height: field.frame.height)) }
    manager.ensureLayout(for: container)
    let limit = max(120, (window?.frame.height ?? 700) / 3)
    return min(limit, max(25, ceil(manager.usedRect(for: container).height) + 8))
  }
}

final class ComposerField: NSTextView {
  weak var owner: ComposerText.Coordinator?
  var placeholder = ""

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    guard string.isEmpty, !hasMarkedText() else { return }
    let style = NSMutableParagraphStyle()
    style.lineBreakMode = .byTruncatingTail
    (placeholder as NSString).draw(in: NSRect(x: 0, y: textContainerInset.height, width: bounds.width, height: 18), withAttributes: [
      .font: Markdown.body, .foregroundColor: NSColor.placeholderTextColor, .paragraphStyle: style])
  }

  override func keyDown(with event: NSEvent) {
    let modifiers = event.modifierFlags.intersection([.command, .shift, .option, .control])
    if event.keyCode == 36 || event.keyCode == 76 {
      if modifiers == .command {
        owner?.parent.send(true)
        return
      }
      if !modifiers.isDisjoint(with: [.shift, .option]) {
        insertNewlineIgnoringFieldEditor(nil)
        return
      }
    }
    super.keyDown(with: event)
  }

  override func paste(_ sender: Any?) { paste(from: .general) }
  /// `pasteAsPlainText` does nothing in a field that names the types it reads, as this one does below.
  func paste(from board: NSPasteboard) {
    if !take(board) { readSelection(from: board, type: .string) }
  }
  override var readablePasteboardTypes: [NSPasteboard.PasteboardType] { [.string, .fileURL, .png, .tiff] }
  override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
    take(sender.draggingPasteboard) || super.performDragOperation(sender)
  }

  /// Pictures become attachments; other files, their paths.
  private func take(_ board: NSPasteboard) -> Bool {
    guard let owner else { return false }
    let files = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    if !files.isEmpty {
      let pictures = owner.parent.acceptsImages ? files.compactMap(Conversation.Picture.init(file:)) : []
      if pictures.count == files.count {
        owner.parent.paste(pictures)
      } else {
        insertText(files.map { $0.path(percentEncoded: false) }.joined(separator: " "), replacementRange: selectedRange())
      }
      return true
    }
    guard owner.parent.acceptsImages, board.string(forType: .string) == nil,
          let data = board.data(forType: .png) ?? board.data(forType: .tiff),
          let picture = Conversation.Picture(image: data) else { return false }
    owner.parent.paste([picture])
    return true
  }
}

extension Conversation.Picture {
  /// The daemon takes PNG and JPEG; everything else a Mac can read is turned into PNG.
  init?(image: Data) {
    if image.starts(with: [0x89, 0x50, 0x4E, 0x47]) {
      self.init(data: image, mediaType: .imagePng)
    } else if image.starts(with: [0xFF, 0xD8, 0xFF]) {
      self.init(data: image, mediaType: .imageJpeg)
    } else {
      guard let png = NSBitmapImageRep(data: image)?.representation(using: .png, properties: [:]) else { return nil }
      self.init(data: png, mediaType: .imagePng)
    }
  }
  /// Kept where macOS may clear it once the disk is short of room.
  func saved() throws -> URL {
    let folder = URL.cachesDirectory.appending(path: "\(AppIdentity.name)/Pictures")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let file = folder.appending(path: "\(UUID().uuidString.lowercased()).\(mediaType == .imageJpeg ? "jpg" : "png")")
    try data.write(to: file, options: .atomic)
    return file
  }
  init?(file: URL) {
    guard UTType(filenameExtension: file.pathExtension)?.conforms(to: .image) == true,
          let data = try? Data(contentsOf: file) else { return nil }
    self.init(image: data)
  }
}
