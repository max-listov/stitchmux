import SwiftUI

/// A sum of money that is counted on while one looks: the digits stand on drums, and a drum turns the
/// next one over as it goes from nine to nought.
struct Odometer: View {
  let value: Double
  /// What the sum is of. A sum of something else is turned to at once, more of the same is counted
  /// up until the next answer is due.
  let subject: AnyHashable
  @Environment(\.accessibilityReduceMotion) private var isStill

  var body: some View {
    Drums(cents: (max(0, value) * 100).rounded(), subject: subject, isStill: isStill)
      .accessibilityElement().accessibilityLabel(Amount.dollars(value))
  }

  nonisolated static let quick: TimeInterval = 0.5
  /// What the agents spent since the last answer is counted up until the next one. Fifty dollars at once
  /// is another machine that answered: a sum that is known must not be shown as a smaller one for long.
  nonisolated static func length(from: Double, to: Double) -> TimeInterval {
    to > from && to - from < 5_000 ? UsageStore.pulse / .seconds(1) : quick
  }

  struct Turn: Equatable {
    var from: Double
    var to: Double
    var start: Date
    var length: TimeInterval
    /// Where the drums stand, in cents: between two of them while they turn, on one when they rest.
    func cents(_ now: Date) -> Double {
      let part = length > 0 ? min(1, max(0, now.timeIntervalSince(start) / length)) : 1
      return part >= 1 ? to : from + (to - from) * part
    }
  }
  /// How far the drum of a place has turned: `3.25` is a quarter of the way from three to four.
  nonisolated static func drum(_ cents: Double, place: Int) -> Double {
    guard place > 0 else { return cents.truncatingRemainder(dividingBy: 10) }
    let digit = (cents / pow(10, Double(place))).rounded(.down).truncatingRemainder(dividingBy: 10)
    return digit + max(0, drum(cents, place: place - 1) - 9)
  }
}

/// The drums are layers, and their whole turn is told to the window server at once. A view that drew each
/// frame itself would lay out the page around it thirty times a second.
private struct Drums: NSViewRepresentable {
  let cents: Double
  let subject: AnyHashable
  let isStill: Bool

  func makeNSView(context: Context) -> DrumsView { DrumsView() }
  func updateNSView(_ view: DrumsView, context: Context) { view.show(cents, of: subject, isStill: isStill) }
  func sizeThatFits(_ proposal: ProposedViewSize, nsView: DrumsView, context: Context) -> CGSize? { nsView.fittingSize(of: cents) }
}

final class DrumsView: NSView {
  private var turn = Odometer.Turn(from: 0, to: 0, start: .distantPast, length: 0)
  private var subject: AnyHashable?
  private static let fonts = (whole: font(46, .semibold), cents: font(24, .medium))

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
  }
  @available(*, unavailable) required init?(coder: NSCoder) { nil }
  override var isFlipped: Bool { true }

  func show(_ cents: Double, of subject: AnyHashable, isStill: Bool) {
    guard cents != turn.to || subject != self.subject else { return }
    let isFirst = self.subject == nil
    let length = subject == self.subject ? Odometer.length(from: turn.to, to: cents) : Odometer.quick
    let now = Date.now
    turn = .init(from: isFirst ? cents : turn.cents(now), to: cents, start: now, length: isFirst || isStill ? 0 : length)
    self.subject = subject
    build()
  }
  func fittingSize(of cents: Double) -> CGSize {
    CGSize(width: Self.pieces(cents).reduce(0) { $0 + Self.width($1) }.rounded(.up), height: Self.height)
  }
  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    build()
  }
  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    build()
  }

  // MARK: Layers

  @MainActor private struct Piece {
    let character: Character
    /// Counted from the last cent; nil for what is not a digit.
    let place: Int?
    let isCents: Bool
    var font: NSFont { isCents ? DrumsView.fonts.cents : DrumsView.fonts.whole }
  }
  /// The cents are the last two and stand back.
  private static func pieces(_ cents: Double) -> [Piece] {
    let text = Array(Amount.dollars(cents / 100))
    let small = text.lastIndex { ".,".contains($0) } ?? text.count
    return text.indices.map { at in
      Piece(character: text[at], place: text[at].isNumber ? text[(at + 1)...].count(where: \.isNumber) : nil, isCents: at >= small)
    }
  }
  private static func font(_ size: CGFloat, _ weight: NSFont.Weight) -> NSFont {
    let base = NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight)
    return base.fontDescriptor.withDesign(.rounded).flatMap { NSFont(descriptor: $0, size: size) } ?? base
  }
  private static func width(_ piece: Piece) -> CGFloat { (String(piece.character) as NSString).size(withAttributes: [.font: piece.font]).width }
  private static let height = (fonts.whole.ascender - fonts.whole.descender).rounded(.up)
  /// Of a digit to the next one on its drum. A little more than a digit is high.
  private static func pitch(_ font: NSFont) -> CGFloat { (font.capHeight * 1.34).rounded() }
  /// What is seen above and below a digit: less than there is to the next one, which must not show at rest.
  private static func margin(_ font: NSFont) -> CGFloat { font.capHeight * 0.24 }

  private func build() {
    guard let layer, subject != nil else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    layer.sublayers = nil
    var x: CGFloat = 0
    for piece in Self.pieces(turn.to) {
      let (font, width) = (piece.font, Self.width(piece))
      let (pitch, margin) = (Self.pitch(font), Self.margin(font))
      let digits = piece.place == nil ? [String(piece.character)] : (0...10).map { String($0 % 10) }
      let strip = strip(digits, font: font, width: width, pitch: pitch, color: piece.isCents ? .secondaryLabelColor : .labelColor)
      // The drum shows through a window around its digit, soft at both ends.
      let window = CALayer()
      let base = Self.fonts.whole.ascender
      window.frame = CGRect(x: x, y: base - font.capHeight - margin, width: width, height: font.capHeight + margin * 2)
      strip.frame.origin = CGPoint(x: 0, y: margin + font.capHeight - font.ascender)
      window.addSublayer(strip)
      if let place = piece.place {
        let mask = CAGradientLayer()
        mask.frame = window.bounds
        mask.colors = [0, 1, 1, 0].map { NSColor.black.withAlphaComponent($0).cgColor }
        mask.locations = [0, 0.15, 0.85, 1]
        window.masksToBounds = true
        window.mask = mask
        strip.transform = CATransform3DMakeTranslation(0, -Odometer.drum(turn.to, place: place) * pitch, 0)
        roll(strip, place: place, pitch: pitch)
      }
      layer.addSublayer(window)
      x += width
    }
  }
  /// The rest of the turn, frame by frame. From nought back to nine is a jump that nobody sees.
  private func roll(_ strip: CALayer, place: Int, pitch: CGFloat) {
    let left = turn.length - Date.now.timeIntervalSince(turn.start)
    guard left > 0.05, turn.from != turn.to else { return }
    let frames = Int(left * 60)
    let begun = turn.length - left
    let places = (0...frames).map { frame in
      -Odometer.drum(turn.cents(turn.start + begun + left * Double(frame) / Double(frames)), place: place) * pitch
    }
    guard places.contains(where: { $0 != places[0] }) else { return }
    let roll = CAKeyframeAnimation(keyPath: "transform.translation.y")
    roll.values = Array(places.dropLast())
    roll.calculationMode = .discrete
    roll.duration = left
    strip.add(roll, forKey: "roll")
  }
  private func strip(_ digits: [String], font: NSFont, width: CGFloat, pitch: CGFloat, color: NSColor) -> CALayer {
    let line = (font.ascender - font.descender).rounded(.up)
    let size = CGSize(width: width, height: line + pitch * CGFloat(digits.count - 1))
    let scale = window?.backingScaleFactor ?? 2
    let strip = CALayer()
    strip.frame = CGRect(origin: .zero, size: size)
    strip.contentsScale = scale
    // Drawn here and now: an image that draws itself later takes the colors of whatever is current then.
    guard let picture = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: Int((size.width * scale).rounded(.up)), pixelsHigh: Int((size.height * scale).rounded(.up)), bitsPerSample: 8,
      samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
      let context = NSGraphicsContext(bitmapImageRep: picture)
    else { return strip }
    strip.frame.size = CGSize(width: CGFloat(picture.pixelsWide) / scale, height: CGFloat(picture.pixelsHigh) / scale)
    effectiveAppearance.performAsCurrentDrawingAppearance {
      NSGraphicsContext.saveGraphicsState()
      NSGraphicsContext.current = context
      context.cgContext.scaleBy(x: scale, y: scale)
      for (at, digit) in digits.enumerated() {
        let y = strip.frame.height - line - CGFloat(at) * pitch
        (digit as NSString).draw(at: CGPoint(x: 0, y: y), withAttributes: [.font: font, .foregroundColor: color])
      }
      NSGraphicsContext.restoreGraphicsState()
    }
    strip.contents = picture.cgImage
    return strip
  }
}
