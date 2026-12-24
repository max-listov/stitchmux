import AppKit
import SwiftUI

/// Movement the window server draws by itself: the app does nothing while it runs.
@MainActor
enum Motion {
  static var isReduced: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  /// Runs without end, in step with every other one: a view made anew goes on where the last one was.
  static func forever(_ animation: CAPropertyAnimation, _ seconds: Double) -> CAPropertyAnimation {
    animation.duration = seconds
    animation.repeatCount = .infinity
    // A moment all of them share, long past. Zero would mean "from now".
    animation.beginTime = 1
    animation.isRemovedOnCompletion = false
    return animation
  }
}

/// Four dots a light runs round, each fading while the next one brightens.
final class ActivityMark: NSView {
  static let size = NSSize(width: 11.5, height: 11.5)
  private static let turn = 1.2
  private static let samples = 24
  /// How bright a dot is, by the part of a turn since the light was on it: a long tail behind, a short rise before.
  static func light(_ since: Double) -> Double {
    let tail = 0.72
    let part = since < tail ? since / tail : (1 - since) / (1 - tail)
    return 0.2 + 0.8 * (1 + cos(.pi * part)) / 2
  }

  private let dots = (0..<4).map { _ in CALayer() }
  init() {
    super.init(frame: .zero)
    wantsLayer = true
    for (index, dot) in dots.enumerated() {
      dot.frame = NSRect(x: index == 0 || index == 3 ? 1 : 7, y: index < 2 ? 1 : 7, width: 3.5, height: 3.5)
      dot.cornerRadius = 1.75
      dot.opacity = Float(Self.light(Double(4 - index) / 4))
      layer?.addSublayer(dot)
    }
    dots[0].opacity = 1
  }
  required init?(coder: NSCoder) { nil }
  override func updateLayer() { dots.forEach { $0.backgroundColor = Palette.accent.cgColor } }
  override var wantsUpdateLayer: Bool { true }
  override var isHidden: Bool { didSet { if isHidden != oldValue { animate() } } }
  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    animate()
  }
  private func animate() {
    dots.forEach { $0.removeAllAnimations() }
    guard window != nil, !isHidden, !Motion.isReduced else { return }
    for (index, dot) in dots.enumerated() {
      let light = CAKeyframeAnimation(keyPath: "opacity")
      light.values = (0...Self.samples).map { step in
        let since = Double(step) / Double(Self.samples) - Double(index) / 4
        return Self.light(since - since.rounded(.down))
      }
      light.calculationMode = .linear
      dot.add(Motion.forever(light, Self.turn), forKey: "light")
    }
  }
}

struct ActivityDots: NSViewRepresentable {
  func makeNSView(context: Context) -> ActivityMark { ActivityMark() }
  func updateNSView(_ view: ActivityMark, context: Context) {}
  func sizeThatFits(_ proposal: ProposedViewSize, nsView: ActivityMark, context: Context) -> CGSize? { ActivityMark.size }
}

/// Stands where something is still being read: a quiet field with a light that passes over it.
final class Shimmer: NSView {
  private let shine = CAGradientLayer()
  init(radius: CGFloat = 0) {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = radius
    layer?.masksToBounds = true
    shine.startPoint = CGPoint(x: 0, y: 0.5)
    shine.endPoint = CGPoint(x: 1, y: 0.5)
    shine.locations = [-1, -0.5, 0]
    layer?.addSublayer(shine)
  }
  required init?(coder: NSCoder) { nil }
  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() {
    layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.06).cgColor
    let clear = NSColor.labelColor.withAlphaComponent(0).cgColor
    shine.colors = [clear, NSColor.labelColor.withAlphaComponent(0.11).cgColor, clear]
  }
  override func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    shine.frame = bounds
    CATransaction.commit()
  }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override var isHidden: Bool { didSet { if isHidden != oldValue { animate() } } }
  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    animate()
  }
  var isMoving: Bool { shine.animation(forKey: "pass") != nil }
  private func animate() {
    shine.removeAllAnimations()
    guard window != nil, !isHidden, !Motion.isReduced else { return }
    let pass = CABasicAnimation(keyPath: "locations")
    pass.fromValue = [-1, -0.5, 0]
    pass.toValue = [1, 1.5, 2]
    shine.add(Motion.forever(pass, 1.5), forKey: "pass")
  }
}

/// A conversation that is still being read, in the shape of one.
struct ConversationSkeleton: View {
  private struct Bar: NSViewRepresentable {
    func makeNSView(context: Context) -> Shimmer { Shimmer(radius: 5) }
    func updateNSView(_ view: Shimmer, context: Context) {}
  }
  private static let answers: [[CGFloat]] = [[0.92, 0.97, 0.58], [0.88, 0.95, 0.9, 0.36], [0.94, 0.71]]
  /// One that is read at once should not flash this first.
  @ViewState private var isLate = false

  var body: some View {
    GeometryReader { place in
      let content = EntryLayout.content(place.size.width)
      VStack(alignment: .leading, spacing: 26) {
        ForEach(Self.answers.indices, id: \.self) { index in
          Bar().frame(width: content.width * [0.44, 0.3, 0.52][index], height: 40).frame(maxWidth: .infinity, alignment: .trailing)
          VStack(alignment: .leading, spacing: 11) {
            ForEach(Self.answers[index].indices, id: \.self) { line in
              Bar().frame(width: content.width * Self.answers[index][line], height: 11)
            }
          }
        }
      }
      .frame(width: content.width)
      .padding(.leading, content.x)
      .frame(width: place.size.width, height: place.size.height, alignment: .bottomLeading)
      .clipped()
    }
    .padding(.bottom, 24)
    .opacity(isLate ? 1 : 0)
    .task {
      try? await Task.sleep(for: .milliseconds(150))
      withAnimation(.easeOut(duration: 0.2)) { isLate = true }
    }
    .accessibilityElement(children: .ignore).accessibilityLabel("Reading the conversation")
  }
}
