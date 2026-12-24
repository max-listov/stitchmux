import SwiftUI

/// The last hour of the machines that told it, as one.
struct UsageHour: Equatable {
  struct Spender: Identifiable, Equatable {
    let machine: String
    /// Nil for the conversations that belong to no session.
    let session: String?
    let agent: String
    let model: String
    let value: Double
    let isPriced: Bool
    let last: Date
    var id: String { "\(machine):\(session ?? "\(agent)…")" }
  }
  /// Oldest first.
  let minutes: [Double]
  /// The most first.
  let spenders: [Spender]
  var total: Double { minutes.reduce(0, +) }
  /// What an hour would come to at the speed of the last minutes.
  var speed: Double { Self.perHour(minutes.suffix(Self.window)) }
  /// The end of the dial: a round number that the fastest minutes of this hour fit under.
  var limit: Double {
    var fastest = speed
    for last in minutes.indices.dropFirst(Self.window - 1) {
      fastest = max(fastest, Self.perHour(minutes[(last - Self.window + 1)...last]))
    }
    return Self.round(fastest)
  }
  private static func perHour(_ window: ArraySlice<Double>) -> Double {
    window.reduce(0, +) * Double(60 / Self.window)
  }
  /// One request may cost dollars: fewer minutes jump, more are late.
  private static let window = 5

  init(_ paces: [UsagePace], measure: UsageLedger.Measure) {
    var minutes = Array(repeating: 0.0, count: 60)
    for pace in paces {
      for (at, minute) in pace.minutes.suffix(60).enumerated() { minutes[at] += measure == .cost ? minute.costUsd : Double(minute.tokens) }
    }
    self.minutes = minutes
    spenders = paces.flatMap { pace in
      pace.spenders.map { spender in
        Spender(machine: pace.machine, session: spender.session, agent: spender.provider.rawValue, model: UsageLedger.Slice.name(spender.model),
                value: measure == .cost ? spender.costUsd : Double(spender.tokens),
                isPriced: measure == .tokens || spender.costUsd > 0 || spender.unpricedTokens == 0, last: Time.date(spender.lastAt) ?? .distantPast)
      }
    }
    .sorted { ($0.value, $1.id) > ($1.value, $0.id) }
  }

  /// The nearest of 1, 2 or 5 with noughts that is not less.
  static func round(_ value: Double) -> Double {
    guard value > 0 else { return 1 }
    let power = pow(10, log10(value).rounded(.down))
    return [1, 2, 5, 10].map { $0 * power }.first { $0 >= value * 0.999_999 } ?? value
  }
}

/// Read apart from the page, whose sums do not change with it.
struct UsageLastHour: View {
  let store: UsageStore
  let machine: String?
  let measure: UsageLedger.Measure
  let fleet: FleetStore
  let open: (String) -> Void
  var body: some View {
    let paces = store.paces().filter { machine == nil || $0.machine == machine }
    if !paces.isEmpty { UsageHourCard(hour: UsageHour(paces, measure: measure), measure: measure, fleet: fleet, open: open) }
  }
}

/// How fast the fleet spends, how the hour went, and who spends it.
struct UsageHourCard: View {
  let hour: UsageHour
  let measure: UsageLedger.Measure
  let fleet: FleetStore
  let open: (String) -> Void
  @ViewState private var showsAll = false
  private static let short = 5

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      UsageHeading("Last Hour")
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .top, spacing: 30) {
          dial.frame(width: 250)
          who.frame(minWidth: 380)
        }
        VStack(spacing: 18) {
          dial.frame(maxWidth: 300)
          who
        }
      }
    }
    .usageCard()
  }

  private var dial: some View {
    VStack(spacing: 10) {
      Speedometer(speed: hour.speed, limit: hour.limit, measure: measure).frame(height: 196)
      UsageMinutes(minutes: hour.minutes, measure: measure).frame(height: 34)
      Text("\(measure.text(hour.total)) in the last hour").font(.callout).foregroundStyle(.secondary)
        .contentTransition(.numericText(value: hour.total)).animation(.snappy, value: hour.total)
    }
    .monospacedDigit()
  }

  @ViewBuilder private var who: some View {
    let shown = showsAll ? hour.spenders : Array(hour.spenders.prefix(Self.short))
    let most = hour.spenders.first?.value ?? 0
    VStack(alignment: .leading, spacing: 2) {
      if hour.spenders.isEmpty {
        Text("Nobody worked in the last hour").foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 200)
      }
      ForEach(shown) { spender in
        UsageSpenderRow(spender: spender, session: spender.session.flatMap { fleet.session("\(spender.machine):\($0)") }, most: most, whole: hour.total, measure: measure, open: open)
      }
      if hour.spenders.count > Self.short {
        Button(showsAll ? "Show Fewer" : "Show All \(hour.spenders.count)") { showsAll.toggle() }.buttonStyle(.link).padding(.leading, 8).padding(.top, 4)
      }
    }
    .animation(.snappy, value: shown.map(\.id))
  }
}

private struct UsageSpenderRow: View {
  let spender: UsageHour.Spender
  let session: Session?
  let most: Double
  let whole: Double
  let measure: UsageLedger.Measure
  let open: (String) -> Void
  @ViewState private var isPointed = false

  var body: some View {
    // A long answer may take a few minutes and is counted when it is there.
    let isBusy = Date.now.timeIntervalSince(spender.last) < 180
    let row = HStack(spacing: 11) {
      if let session { SessionFace(session: session, size: 26) } else { AgentIcon(name: spender.agent, size: 20).frame(width: 26, height: 26) }
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(session?.name ?? spender.session ?? "Outside of sessions").fontWeight(.medium).foregroundStyle(spender.session == nil ? .secondary : .primary)
          Text("\(spender.model) · \(spender.machine)").font(.caption).foregroundStyle(.tertiary)
          Spacer(minLength: 8)
          if !isBusy { Text(Time.ago(spender.last)).font(.caption).foregroundStyle(.tertiary).help("Since its last request") }
        }
        .lineLimit(1)
        GeometryReader { room in
          Capsule().fill(.quaternary.opacity(0.6))
          Capsule().fill(UsageColor.agent(spender.agent).opacity(isBusy ? 1 : 0.45))
            .frame(width: most > 0 ? max(3, room.size.width * spender.value / most) : 0)
        }
        .frame(height: 4).animation(.smooth(duration: 0.6), value: spender.value / max(most, .leastNonzeroMagnitude))
      }
      VStack(alignment: .trailing, spacing: 1) {
        if spender.isPriced {
          Text(measure.text(spender.value)).fontWeight(.semibold).contentTransition(.numericText(value: spender.value)).animation(.snappy, value: spender.value)
          Text(Amount.share(spender.value, of: whole)).font(.caption).foregroundStyle(.secondary)
        } else { Text("not known").foregroundStyle(.tertiary).help("Nobody publishes a price of \(spender.model)") }
      }
      .frame(width: 76, alignment: .trailing)
    }
    .monospacedDigit().padding(.horizontal, 8).padding(.vertical, 5)
    .background(isPointed && session != nil ? AnyShapeStyle(.quaternary.opacity(0.6)) : AnyShapeStyle(.clear), in: .rect(cornerRadius: 8, style: .continuous))
    .contentShape(.rect)
    if let session {
      Button { open(session.id) } label: { row }.buttonStyle(.plain).onHover { isPointed = $0 }.help("Open \(session.name)")
    } else { row }
  }
}

/// The hour by the minute, the last one at the right.
private struct UsageMinutes: View {
  let minutes: [Double]
  let measure: UsageLedger.Measure
  var body: some View {
    let most = minutes.max() ?? 0
    HStack(alignment: .bottom, spacing: 1.5) {
      ForEach(Array(minutes.enumerated()), id: \.offset) { at, value in
        let ago = minutes.count - at
        GeometryReader { room in
          Capsule().fill(value > 0 ? AnyShapeStyle(Color.accentColor.opacity(ago <= 5 ? 1 : 0.45)) : AnyShapeStyle(.quaternary))
            .frame(height: most > 0 ? max(2, room.size.height * value / most) : 2).frame(maxHeight: .infinity, alignment: .bottom)
        }
        .contentShape(.rect).help("\(ago == 1 ? "This minute" : "\(ago - 1) min ago"): \(measure.text(value))")
      }
    }
    .animation(.smooth(duration: 0.5), value: minutes).accessibilityHidden(true)
  }
}

/// The speed of spending: how much an hour like the last minutes comes to.
struct Speedometer: View {
  let speed: Double
  let limit: Double
  let measure: UsageLedger.Measure
  @Environment(\.accessibilityReduceMotion) private var isStill
  /// From the lower left over the top to the lower right.
  private static let sweep = 240.0
  /// A circle begins at the right and goes round by way of the bottom.
  private static let beginning = Angle.degrees(90 + (360 - sweep) / 2)

  var body: some View {
    let part = limit > 0 ? min(1, max(0, speed / limit)) : 0
    GeometryReader { room in
      // The open part at the bottom takes no room.
      let radius = min(room.size.width / 2, room.size.height / 1.82) - 8
      let centre = CGPoint(x: room.size.width / 2, y: radius + 8)
      ZStack {
        arc(1).stroke(.quaternary, style: StrokeStyle(lineWidth: 11, lineCap: .round)).rotationEffect(Self.beginning).frame(width: radius * 2, height: radius * 2).position(centre)
        arc(max(0.001, part)).stroke(Color.accentColor, style: StrokeStyle(lineWidth: 11, lineCap: .round))
          .rotationEffect(Self.beginning).frame(width: radius * 2, height: radius * 2).position(centre).opacity(speed > 0 ? 1 : 0)
        ForEach(0...10, id: \.self) { mark in
          Capsule().fill(mark % 5 == 0 ? .secondary : .tertiary).frame(width: 1.5, height: mark % 5 == 0 ? 8 : 5)
            .offset(y: -(radius - 15)).rotationEffect(angle(Double(mark) / 10)).position(centre)
        }
        ForEach([0.0, 1], id: \.self) { mark in
          let turn = angle(mark).radians - .pi / 2
          Text(measure == .cost ? Amount.wholeDollars(limit * mark) : Amount.short(limit * mark)).font(.caption2).foregroundStyle(.tertiary)
            .position(x: centre.x + cos(turn) * (radius - 33), y: centre.y + sin(turn) * (radius - 29))
        }
        Needle().fill(.primary).frame(width: 7, height: radius - 14).offset(y: -(radius - 14) / 2).rotationEffect(angle(part)).position(centre)
        Circle().fill(.primary).frame(width: 13, height: 13).position(centre)
        VStack(spacing: 0) {
          Text(measure == .cost ? Amount.money(speed) : Amount.short(speed)).font(.system(size: 24, weight: .semibold, design: .rounded)).contentTransition(.numericText(value: speed))
          Text("an hour, now").font(.caption).foregroundStyle(.secondary)
        }
        .position(x: centre.x, y: centre.y + radius * 0.5 + 16)
      }
      .animation(isStill ? nil : .spring(duration: 1.1, bounce: 0.25), value: part)
      .animation(.snappy, value: speed)
    }
    .monospacedDigit()
    .accessibilityElement().accessibilityLabel("Speed").accessibilityValue("\(measure.text(speed)) an hour")
  }
  private func angle(_ part: Double) -> Angle { .degrees(-Self.sweep / 2 + Self.sweep * part) }
  private func arc(_ part: Double) -> some Shape { Circle().trim(from: 0, to: Self.sweep / 360 * part) }

  private struct Needle: Shape {
    func path(in room: CGRect) -> Path {
      Path { path in
        path.move(to: CGPoint(x: room.midX - 0.8, y: room.minY))
        path.addLine(to: CGPoint(x: room.midX + 0.8, y: room.minY))
        path.addLine(to: CGPoint(x: room.maxX, y: room.maxY))
        path.addLine(to: CGPoint(x: room.minX, y: room.maxY))
        path.closeSubpath()
      }
    }
  }
}
