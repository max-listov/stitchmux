import AppKit
import SwiftUI

/// Where the menu bar panel sits: centred under the status item with a small gap, its top edge
/// fixed while the content grows or shrinks, kept comfortably inside the screen's visible frame
/// (Floating UI style) so tall content scrolls cleanly inside instead of hitting the screen edge.
enum MenuPanelGeometry {
  static let gap: CGFloat = 5
  static let screenMargin: CGFloat = 8
  static let bottomMargin: CGFloat = 16
  static let maxVisibleHeightRatio: CGFloat = 0.86

  static func maxHeight(anchor: CGRect, visibleFrame: CGRect) -> CGFloat {
    let top = min(anchor.minY, visibleFrame.maxY) - gap
    let clearingBottom = max(0, floor(top - visibleFrame.minY - bottomMargin))
    let floatingCap = max(0, floor(visibleFrame.height * maxVisibleHeightRatio))
    return min(clearingBottom, floatingCap)
  }

  static func frame(contentSize: CGSize, anchor: CGRect, visibleFrame: CGRect) -> CGRect {
    let width = contentSize.width
    let minX = visibleFrame.minX + screenMargin
    let maxX = max(minX, visibleFrame.maxX - screenMargin - width)
    let x = min(max((anchor.midX - width / 2).rounded(), minX), maxX)
    let top = min(anchor.minY, visibleFrame.maxY) - gap
    let available = maxHeight(anchor: anchor, visibleFrame: visibleFrame)
    let height = min(available, ceil(contentSize.height))
    return CGRect(x: x, y: top - height, width: width, height: height)
  }
}

/// Shared dynamic height cap injected into the SwiftUI root so `ScrollView` activates and
/// `MenuPanelChrome` always renders its bottom rounded corners inside the floating panel bounds.
@MainActor
private final class MenuPanelConstraints: ObservableObject {
  @Published var maxHeight: CGFloat?
}

private struct MenuPanelBoundedRoot<Content: View>: View {
  @ObservedObject var constraints: MenuPanelConstraints
  let content: Content

  var body: some View {
    content.frame(maxHeight: constraints.maxHeight)
  }
}

/// Borderless panel that hosts the menu bar card. It takes keyboard focus and never becomes the main window.
final class MenuPopoverPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

@MainActor
final class MenuPanelController {
  private let panel: MenuPopoverPanel
  private let hosting: NSHostingController<AnyView>
  private let constraints = MenuPanelConstraints()
  private var anchor: CGRect = .zero
  private var visibleFrame: CGRect = .zero
  private var sizeObservation: NSKeyValueObservation?

  var isShown: Bool { panel.isVisible }
  var window: NSWindow { panel }

  init<Content: View>(rootView: Content) {
    let bounded = MenuPanelBoundedRoot(constraints: constraints, content: rootView)
    hosting = NSHostingController(rootView: AnyView(bounded))
    hosting.sizingOptions = [.preferredContentSize]
    panel = MenuPopoverPanel(
      contentRect: .zero,
        styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: true
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .popUpMenu
    panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient, .ignoresCycle]
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.animationBehavior = .none
    panel.contentMinSize = NSSize(width: 100, height: 80)

    let contentView = hosting.view
    contentView.autoresizingMask = [.width, .height]
    panel.contentView = contentView

    sizeObservation = hosting.observe(\.preferredContentSize, options: [.new]) { [weak self] _, _ in
      MainActor.assumeIsolated { self?.relayout() }
    }
  }

  func show(anchor: CGRect, visibleFrame: CGRect) {
    self.anchor = anchor
    self.visibleFrame = visibleFrame
    relayout(measure: true)
    panel.alphaValue = 0
    panel.orderFrontRegardless()
    panel.makeKey()
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.12
      panel.animator().alphaValue = 1
    }
  }

  func close() {
    guard panel.isVisible else { return }
    panel.orderOut(nil)
  }

  private func relayout(measure: Bool = false) {
    guard measure || panel.isVisible else { return }
    let cap = MenuPanelGeometry.maxHeight(anchor: anchor, visibleFrame: visibleFrame)
    if cap > 0 {
      if constraints.maxHeight != cap { constraints.maxHeight = cap }
      panel.contentMaxSize = NSSize(width: max(PanelView.width, visibleFrame.width), height: cap)
    }
    let proposalHeight = cap > 0 ? cap : 10_000
    let proposalWidth = max(PanelView.width, visibleFrame.width > 0 ? visibleFrame.width : 10_000)
    let size = hosting.sizeThatFits(in: CGSize(width: proposalWidth, height: proposalHeight))
    guard size.width > 0, size.height > 0 else { return }
    let frame = MenuPanelGeometry.frame(contentSize: size, anchor: anchor, visibleFrame: visibleFrame)
    if frame != panel.frame {
      panel.setFrame(frame, display: true)
      hosting.view.frame = CGRect(origin: .zero, size: frame.size)
      panel.invalidateShadow()
    }
  }
}
