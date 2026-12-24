import SwiftUI

extension View {
  /// A block of the usage page.
  func usageCard() -> some View {
    padding(16).frame(maxWidth: .infinity, alignment: .topLeading)
      .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 12, style: .continuous))
  }
}

struct UsageHeading: View {
  let title: String
  init(_ title: String) { self.title = title }
  var body: some View { Text(title).font(.headline).accessibilityAddTraits(.isHeader) }
}

/// One agent: what it used and its share. Under the pointer its line stands out; a click keeps it.
struct UsageAgentRow: View {
  let group: UsageLedger.Group
  let whole: Double
  let measure: UsageLedger.Measure
  let conversations: Int
  let isChosen: Bool
  let isDimmed: Bool
  let point: (Bool) -> Void
  let choose: () -> Void

  var body: some View {
    Button(action: choose) {
      HStack(spacing: 10) {
        Capsule().fill(UsageColor.agent(group.id)).frame(width: 3, height: 30)
        AgentIcon(name: group.id, size: 18)
        VStack(alignment: .leading, spacing: 1) {
          Text(AgentIcon.title(group.id)).fontWeight(.medium)
          Text(Amount.count(conversations, "conversation")).font(.caption).foregroundStyle(.secondary)
        }
        Spacer(minLength: 8)
        VStack(alignment: .trailing, spacing: 1) {
          Text(measure.text(group.sum.value(measure))).fontWeight(.semibold)
          Text("\(Amount.share(group.sum.value(measure), of: whole)) · \(measure == .cost ? "\(Amount.short(group.sum.tokens)) tokens" : Amount.money(group.sum.cost))")
            .font(.caption).foregroundStyle(.secondary)
        }
      }
      .monospacedDigit().lineLimit(1).padding(.horizontal, 8).padding(.vertical, 6)
      .background(isChosen ? AnyShapeStyle(.quaternary) : AnyShapeStyle(.clear), in: .rect(cornerRadius: 8, style: .continuous))
      .contentShape(.rect).opacity(isDimmed ? 0.4 : 1)
    }
    .buttonStyle(.plain).onHover(perform: point)
    .accessibilityAddTraits(isChosen ? .isSelected : [])
    .help(isChosen ? "Show every agent" : "Show only \(AgentIcon.title(group.id))")
  }
}

/// How many times over a subscription paid for itself.
struct UsagePlanCard: View {
  let plan: UsagePlan
  let actions: SessionActions
  let fleet: FleetStore

  var body: some View {
    let account = plan.account
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 7) {
        AgentIcon(name: account.provider, size: 15)
        Text(account.label.split(separator: "@").first.map(String.init) ?? account.label).fontWeight(.medium).lineLimit(1).help(account.label)
      }
      if plan.work.tokens == 0 { Text("Not used").font(.system(size: 30, weight: .semibold, design: .rounded)).foregroundStyle(.tertiary) }
      else if let times = plan.times {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Text(Amount.times(times)).font(.system(size: 30, weight: .semibold, design: .rounded))
          Text("its price").foregroundStyle(.secondary)
        }
      } else { Text(Amount.money(plan.work.cost)).font(.system(size: 30, weight: .semibold, design: .rounded)) }
      VStack(alignment: .leading, spacing: 4) {
        Text(detail).fixedSize(horizontal: false, vertical: true)
        price.frame(height: 20)
      }
      .font(.callout).foregroundStyle(.secondary)
    }
    .monospacedDigit().frame(maxHeight: .infinity, alignment: .top).usageCard()
  }

  private var detail: String {
    // A subscription younger than the period is counted, and said, from its first day.
    let since = plan.isWhole ? "" : " in \(Amount.count(plan.days, "day"))"
    if plan.work.tokens == 0 { return plan.price.map { $0 > 0 ? "\(Amount.plan($0)) paid\(since)" : "free of charge" } ?? "in this period" }
    guard let price = plan.price else { return "of work at API prices\(since)" }
    return price > 0 ? "\(Amount.money(plan.work.cost)) of work for \(Amount.plan(price))\(since)" : "\(Amount.money(plan.work.cost)) of work, free of charge"
  }

  private var price: some View {
    HStack(spacing: 5) {
      Text(plan.account.planName ?? "Plan")
      Text("·")
      if let monthly = plan.account.monthlyUsd ?? nil { Text("\(Amount.plan(monthly)) a month") } else { Text("price not known") }
      PlanPriceButton(account: plan.account, actions: actions, fleet: fleet)
    }
    .lineLimit(1)
  }
}

/// The cost cut by what was paid for. The parts are one hue: they are kinds of one thing.
struct UsageSplit: View {
  let sum: UsageLedger.Sum
  let measure: UsageLedger.Measure

  private struct Part: Identifiable { let id: String; let value: Double; let strength: Double }
  private var parts: [Part] {
    let strengths: [UsageLedger.Kind: Double] = [.cached: 0.95, .kept: 0.68, .written: 0.45, .read: 0.27]
    let values = measure == .cost ? sum.parts : sum.kinds
    let kinds = UsageLedger.Kind.allCases.map { Part(id: $0.title, value: values[$0] ?? 0, strength: strengths[$0] ?? 1) }
    let rest = measure == .cost ? [Part(id: "Not split by the agent", value: sum.unsplit, strength: 0.13)] : []
    let whole = sum.value(measure)
    return (kinds + rest).filter { $0.value > whole / 10_000 }.sorted { $0.strength > $1.strength }
  }

  var body: some View {
    let whole = sum.value(measure)
    VStack(alignment: .leading, spacing: 12) {
      GeometryReader { room in
        let width = max(0, room.size.width - CGFloat(max(0, parts.count - 1)) * 2)
        HStack(spacing: 2) {
          ForEach(parts) { part in
            Rectangle().fill(Color.accentColor.opacity(part.strength)).frame(width: max(2, width * part.value / max(whole, .leastNonzeroMagnitude)))
              .help("\(part.id): \(measure.text(part.value))")
          }
        }
      }
      .frame(height: 12).clipShape(.capsule).accessibilityHidden(true)
      Grid(alignment: .trailing, horizontalSpacing: 14, verticalSpacing: 7) {
        ForEach(parts) { part in
          GridRow {
            HStack(spacing: 7) {
              RoundedRectangle(cornerRadius: 2).fill(Color.accentColor.opacity(part.strength)).frame(width: 9, height: 9)
              Text(part.id)
            }
            .gridColumnAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
            Text(measure.text(part.value))
            Text(Amount.share(part.value, of: whole)).foregroundStyle(.secondary)
          }
        }
      }
      .monospacedDigit()
    }
  }
}

/// One line of a list of facts.
struct UsageFact: View {
  let title: String
  let value: String
  var detail: String?
  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      Text(title)
      if let detail { Text(detail).font(.callout).foregroundStyle(.secondary) }
      Spacer()
      Text(value).fontWeight(.medium)
    }
    .monospacedDigit()
  }
}

/// The same sum by model, by day or by machine.
struct UsageBreakdown: View {
  enum Cut: String, CaseIterable { case model, day, machine }
  let slices: [UsageLedger.Slice]
  let measure: UsageLedger.Measure
  let isHourly: Bool
  @AppStorage("usage.cut") private var cut = Cut.model
  @ViewState private var showsAll = false
  private static let short = 10

  var body: some View {
    let whole = UsageLedger.Sum(slices).value(measure)
    let groups = cut == .day
      ? UsageLedger.groups(slices, by: measure) { Time.iso($0.date) }.sorted { $0.id > $1.id }
      : UsageLedger.groups(slices, by: measure) { cut == .model ? $0.model : $0.machine }
    let largest = groups.map { $0.sum.value(measure) }.max() ?? 0
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        UsageHeading("Breakdown")
        Spacer()
        Picker("Break down by", selection: $cut) {
          Text("Model").tag(Cut.model)
          Text(isHourly ? "Hour" : "Day").tag(Cut.day)
          Text("Machine").tag(Cut.machine)
        }
        .pickerStyle(.segmented).labelsHidden().fixedSize()
      }
      Grid(alignment: .trailing, horizontalSpacing: 20, verticalSpacing: 0) {
        GridRow {
          Text(cut == .model ? "Model" : cut == .machine ? "Machine" : isHourly ? "Hour" : "Day").gridColumnAlignment(.leading)
          Text("Cost"); Text("Share"); Text("Tokens")
        }
        .font(.caption.weight(.medium)).foregroundStyle(.secondary).padding(.bottom, 6)
        ForEach(showsAll ? groups : Array(groups.prefix(Self.short))) { group in
          Divider()
          GridRow {
            name(group).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading)
              .overlay(alignment: .bottomLeading) {
                GeometryReader { room in
                  Capsule().fill(Color.accentColor.opacity(0.75)).frame(width: group.sum.value(measure) > 0 ? max(3, room.size.width * group.sum.value(measure) / largest) : 0, height: 2)
                }
                .frame(height: 2).accessibilityHidden(true)
              }
            cost(group.sum)
            Text(group.sum.value(measure) > 0 ? Amount.share(group.sum.value(measure), of: whole) : "—").foregroundStyle(.secondary)
            Text(Amount.short(group.sum.tokens)).foregroundStyle(measure == .tokens ? .primary : .secondary)
          }
        }
      }
      .monospacedDigit()
      if groups.count > Self.short {
        Button(showsAll ? "Show Fewer" : "Show All \(groups.count)") { showsAll.toggle() }.buttonStyle(.link)
      }
    }
    .onChange(of: cut) { showsAll = false }
  }

  @ViewBuilder private func name(_ group: UsageLedger.Group) -> some View {
    switch cut {
    case .model: HStack(spacing: 8) { AgentIcon(name: AgentIcon.maker(group.id), size: 15); Text(group.id).lineLimit(1).textSelection(.enabled) }
    case .machine: Label(group.id, systemImage: "desktopcomputer")
    case .day:
      let date = Time.date(group.id) ?? .distantPast
      Text(isHourly ? date.formatted(.dateTime.weekday(.abbreviated).hour().minute()) : Time.day(date))
    }
  }
  /// A price nobody knows is not a price of nothing.
  @ViewBuilder private func cost(_ sum: UsageLedger.Sum) -> some View {
    if sum.unpriced >= sum.tokens { Text("not known").foregroundStyle(.tertiary) }
    else {
      Text(Amount.money(sum.cost)).foregroundStyle(measure == .cost ? .primary : .secondary)
        .help(sum.unpriced > 0 ? "And \(Amount.short(sum.unpriced)) tokens at a price that is not known" : "")
    }
  }
}
