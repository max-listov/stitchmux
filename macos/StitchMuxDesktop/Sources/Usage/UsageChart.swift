import Charts
import SwiftUI

/// The colour of an agent on this page. It belongs to the agent, whatever its place in a list; the
/// four are told apart by colour-blind readers in both appearances, and the rest is grey.
enum UsageColor {
  static func agent(_ name: String) -> Color {
    switch name {
    case "claude": pair(0xE8642C, 0xE8703A)
    case "codex": pair(0x0FA284, 0x1FB796)
    case "antigravity": pair(0x7A3FD0, 0x8B45E0)
    case "opencode": pair(0x3A86E8, 0x4C9CF5)
    default: .gray
    }
  }
  private static func pair(_ light: Int, _ dark: Int) -> Color {
    func color(_ value: Int) -> NSColor {
      NSColor(srgbRed: CGFloat(value >> 16 & 0xFF) / 255, green: CGFloat(value >> 8 & 0xFF) / 255, blue: CGFloat(value & 0xFF) / 255, alpha: 1)
    }
    return Color(nsColor: NSColor(name: nil) { $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? color(dark) : color(light) })
  }
}

extension UsageLedger.Measure {
  func text(_ value: Double) -> String { self == .cost ? Amount.money(value) : Amount.short(value) }
}

/// A line for each agent. The pointer reads the values of the day under it.
struct UsageChart: View {
  let series: [UsageLedger.Series]
  let measure: UsageLedger.Measure
  let period: UsagePeriod
  /// The agent that stands out; the others step back.
  let lit: String?
  /// The day under the pointer, given only by a picture of the page.
  var pointed: Date?
  @ViewState private var hovered: Date?

  var body: some View {
    let date = hovered ?? pointed
    Chart {
      ForEach(series) { line in
        let isLit = lit == nil || lit == line.id
        let color = UsageColor.agent(line.id)
        ForEach(line.points) { point in
          AreaMark(x: .value("When", point.date), yStart: .value("None", 0), yEnd: .value("Used", point.value), series: .value("Agent", line.id))
            .foregroundStyle(LinearGradient(colors: [color.opacity(isLit ? 0.26 : 0.03), color.opacity(0)], startPoint: .top, endPoint: .bottom))
          LineMark(x: .value("When", point.date), y: .value("Used", point.value), series: .value("Agent", line.id))
            .foregroundStyle(color.opacity(isLit ? 1 : 0.18)).lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
        }
        .interpolationMethod(.monotone)
      }
      if let date {
        RuleMark(x: .value("When", date)).foregroundStyle(.secondary.opacity(0.5)).lineStyle(StrokeStyle(lineWidth: 1))
        ForEach(series) { line in
          if let value = line.points.first(where: { $0.date == date })?.value, value > 0, lit == nil || lit == line.id {
            PointMark(x: .value("When", date), y: .value("Used", value)).symbolSize(110).foregroundStyle(Color(nsColor: .windowBackgroundColor))
            PointMark(x: .value("When", date), y: .value("Used", value)).symbolSize(52).foregroundStyle(UsageColor.agent(line.id))
          }
        }
      }
    }
    .chartXScale(domain: (series.first?.points.first?.date ?? .now)...(series.first?.points.last?.date ?? .now), range: .plotDimension(padding: period == .week ? 24 : 8))
    .chartXAxis {
      AxisMarks(values: marks) { _ in
        AxisValueLabel(format: period.isHourly ? .dateTime.hour().minute() : period == .week ? .dateTime.weekday(.abbreviated).day() : .dateTime.day().month(.abbreviated), anchor: .top)
      }
    }
    .chartYAxis {
      AxisMarks(values: .automatic(desiredCount: 4)) { value in
        AxisGridLine().foregroundStyle(.quaternary)
        AxisValueLabel { if let amount = value.as(Double.self) { Text(measure == .cost ? Amount.wholeDollars(amount) : Amount.short(amount)) } }
      }
    }
    .chartLegend(.hidden)
    .chartOverlay { chart in
      GeometryReader { room in
        let plot = chart.plotFrame.map { room[$0] } ?? .zero
        Rectangle().fill(.clear).contentShape(.rect).onContinuousHover { phase in
          guard case .active(let point) = phase, let near: Date = chart.value(atX: point.x - plot.minX) else { return hovered = nil }
          hovered = series.first?.points.map(\.date).min { abs($0.timeIntervalSince(near)) < abs($1.timeIntervalSince(near)) }
        }
        if let date, let x = chart.position(forX: date) {
          let isLeft = x < plot.width / 2
          UsageReading(date: date, series: series.filter { lit == nil || lit == $0.id }, measure: measure, isHourly: period.isHourly)
            .frame(width: 210)
            .offset(x: plot.minX + (isLeft ? x + 14 : x - 224), y: 0)
            .allowsHitTesting(false)
        }
      }
    }
    .accessibilityLabel(measure == .cost ? "Cost over time" : "Tokens over time")
  }

  /// Not every day of a long period has room for its name.
  private var marks: [Date] {
    let all = series.first?.points.map(\.date) ?? []
    let step = switch period { case .day: 4; case .week: 1; case .month: 5; case .quarter: 14 }
    return all.enumerated().compactMap { ($0.offset + 1) % step == 0 || step == 1 ? $0.element : nil }
  }
}

/// What every agent used on the day under the pointer.
private struct UsageReading: View {
  let date: Date
  let series: [UsageLedger.Series]
  let measure: UsageLedger.Measure
  let isHourly: Bool
  var body: some View {
    let rows = series.compactMap { line in line.points.first { $0.date == date }.map { (line.id, $0.value) } }.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }
    VStack(alignment: .leading, spacing: 5) {
      HStack {
        Text(isHourly ? date.formatted(.dateTime.weekday(.abbreviated).hour().minute()) : date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated)))
        Spacer()
        if rows.count != 1 { Text(measure.text(rows.reduce(0) { $0 + $1.1 })).fontWeight(.semibold) }
      }
      ForEach(rows, id: \.0) { agent, value in
        HStack(spacing: 6) {
          Circle().fill(UsageColor.agent(agent)).frame(width: 7, height: 7)
          Text(AgentIcon.title(agent)).foregroundStyle(.secondary)
          Spacer()
          Text(measure.text(value))
        }
      }
      if rows.isEmpty { Text("Nothing was used").foregroundStyle(.secondary) }
    }
    .font(.callout).monospacedDigit().padding(10)
    .background { RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.regularMaterial).shadow(color: .black.opacity(0.18), radius: 10, y: 3) }
    .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(.separator) }
  }
}
