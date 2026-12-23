import SwiftUI

/// Slopes under a soft light, for the glass to take its color from: dark ones, or pale for the light look.
struct Backdrop: View {
  @Environment(\.colorScheme) private var look
  private static let slopes: [(left: CGFloat, right: CGFloat, dark: [Color], pale: [Color])] = [
    (0.30, 0.12, [Color(red: 0.36, green: 0.15, blue: 0.13), Color(red: 0.13, green: 0.06, blue: 0.09)], [Color(red: 1, green: 0.80, blue: 0.70), Color(red: 0.97, green: 0.88, blue: 0.84)]),
    (0.58, 0.42, [Color(red: 0.26, green: 0.11, blue: 0.13), Color(red: 0.09, green: 0.04, blue: 0.08)], [Color(red: 0.98, green: 0.72, blue: 0.62), Color(red: 0.95, green: 0.83, blue: 0.80)]),
    (0.86, 0.72, [Color(red: 0.17, green: 0.08, blue: 0.12), Color(red: 0.05, green: 0.03, blue: 0.06)], [Color(red: 0.94, green: 0.66, blue: 0.58), Color(red: 0.90, green: 0.76, blue: 0.75)]),
  ]
  var body: some View {
    let isDark = look == .dark
    ZStack {
      LinearGradient(colors: isDark ? [Color(red: 0.16, green: 0.08, blue: 0.12), Color(red: 0.06, green: 0.04, blue: 0.08)]
                       : [Color(red: 1, green: 0.95, blue: 0.91), Color(red: 0.97, green: 0.90, blue: 0.88)], startPoint: .topLeading, endPoint: .bottomTrailing)
      ForEach(Self.slopes.indices, id: \.self) { index in
        let slope = Self.slopes[index]
        GeometryReader { room in
          let (width, height) = (room.size.width, room.size.height)
          Path { path in
            path.move(to: CGPoint(x: 0, y: height * slope.left))
            path.addCurve(to: CGPoint(x: width, y: height * slope.right), control1: CGPoint(x: width * 0.32, y: height * (slope.left - 0.22)),
                          control2: CGPoint(x: width * 0.64, y: height * (slope.right + 0.22)))
            path.addLine(to: CGPoint(x: width, y: height))
            path.addLine(to: CGPoint(x: 0, y: height))
          }
          .fill(LinearGradient(colors: isDark ? slope.dark : slope.pale, startPoint: .top, endPoint: .bottom))
          .shadow(color: .black.opacity(isDark ? 0.55 : 0.12), radius: 34, y: -12)
        }
      }
      RadialGradient(colors: [Color(red: 1, green: 0.62, blue: 0.4).opacity(0.18), .clear], center: .init(x: 0.7, y: 0), startRadius: 0, endRadius: 640)
    }
    .clipped()
  }
}
