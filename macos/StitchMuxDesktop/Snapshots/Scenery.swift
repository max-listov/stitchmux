import AppKit
import SwiftUI

/// A menu bar with the item of the app opened. The system icons are only the surroundings.
struct SceneryBar: View {
  static let height: CGFloat = 32
  let waiting: Int

  var body: some View {
    HStack(spacing: 17) {
      Image(systemName: "apple.logo").font(.system(size: 15))
      Text(verbatim: "StitchMux").fontWeight(.bold)
      Spacer()
      HStack(spacing: 4) {
        Image(nsImage: AppIdentity.menuIcon()).renderingMode(.template)
        if waiting > 0 { Text("\(waiting)").monospacedDigit() }
      }
      .padding(.horizontal, 9).frame(height: 24).background(.white.opacity(0.24), in: .capsule)
      Image(systemName: "battery.75percent")
      Image(systemName: "wifi")
      Image(systemName: "magnifyingglass")
      Image(systemName: "switch.2")
      Text(Date.now, format: .dateTime.weekday().hour().minute()).monospacedDigit()
    }
    .font(.system(size: 13, weight: .medium)).foregroundStyle(.white)
    .padding(.horizontal, 20)
    .frame(maxWidth: .infinity, maxHeight: .infinity).background(.black.opacity(0.28))
  }
}

/// A curved arrow that leads from a remark to what it is about.
struct Arrow: View {
  let start, end, bend: CGPoint

  var body: some View {
    let angle = atan2(end.y - bend.y, end.x - bend.x)
    Path { path in
      path.move(to: start)
      path.addQuadCurve(to: end, control: bend)
      for side in [-0.5, 0.5] {
        path.move(to: CGPoint(x: end.x - 17 * cos(angle + side), y: end.y - 17 * sin(angle + side)))
        path.addLine(to: end)
      }
    }
    .stroke(Color(red: 1, green: 0.76, blue: 0.52), style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round))
    .shadow(color: .black.opacity(0.5), radius: 6, y: 3)
  }
}

/// A remark in handwriting on a strip of paper, with the number of its step.
struct Note: View {
  let text: String
  let step: Int

  var body: some View {
    HStack(spacing: 10) {
      Text("\(step)").font(.system(size: 19, weight: .heavy, design: .rounded)).foregroundStyle(.white)
        .frame(width: 32, height: 32).background(Color(red: 0.88, green: 0.38, blue: 0.20), in: .circle)
      Text(text).font(.custom("Bradley Hand", size: 28).bold()).foregroundStyle(Color(red: 0.24, green: 0.09, blue: 0.08))
    }
    .lineLimit(1).fixedSize()
    .padding(.leading, 9).padding(.trailing, 18).frame(height: 50)
    .background(Color(red: 0.98, green: 0.94, blue: 0.85), in: .rect(cornerRadius: 14))
    .rotationEffect(.degrees(-1))
    .shadow(color: .black.opacity(0.45), radius: 7, y: 4)
    .padding(12)
  }
}

extension Stage {
  func arrow(from start: CGPoint, to end: CGPoint, bend: CGPoint) {
    place(Arrow(start: start, end: end, bend: bend), at: .zero, size: size)
  }

  @discardableResult
  func note(_ text: String, step: Int, at point: CGPoint) -> CGRect {
    CGRect(origin: point, size: place(Note(text: text, step: step), at: point).frame.size)
  }
}
