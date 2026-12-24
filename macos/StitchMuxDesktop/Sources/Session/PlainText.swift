import AppKit
import SwiftUI

/// Text as it came, line by line: a short one from the top, a longer one open at its end. A scroll view of
/// SwiftUI that turns both ways leaves a short text out of sight on macOS 15.
struct PlainText: NSViewRepresentable {
  let text: String

  func makeNSView(context: Context) -> NSScrollView {
    let words = NSTextView(usingTextLayoutManager: false)
    words.font = .monospacedSystemFont(ofSize: 11.5, weight: .regular)
    words.textColor = .labelColor
    words.isEditable = false
    words.drawsBackground = false
    words.usesFindBar = true
    words.textContainerInset = NSSize(width: 7, height: 12)
    // A line is as long as it was written.
    let endless = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
    words.textContainer?.widthTracksTextView = false
    words.textContainer?.size = endless
    words.maxSize = endless
    words.isHorizontallyResizable = true
    words.isVerticallyResizable = true
    words.autoresizingMask = [.width, .height]
    let scroll = Opening()
    scroll.documentView = words
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = true
    scroll.hasHorizontalScroller = true
    scroll.autohidesScrollers = true
    return scroll
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let words = scroll.documentView as? NSTextView, words.string != text else { return }
    words.string = text
  }

  /// Goes to the end of its text as soon as it has a height.
  private final class Opening: NSScrollView {
    private var isOpen = false
    override func layout() {
      super.layout()
      guard !isOpen, contentSize.height > 0, let words = documentView as? NSTextView else { return }
      isOpen = true
      words.sizeToFit()
      words.scroll(NSPoint(x: 0, y: words.frame.height))
    }
  }
}
