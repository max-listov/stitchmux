import SwiftUI

/// What the agents of the fleet used, what that costs at API prices, and what the subscriptions gave
/// for their price. The numbers are the daemons' own (`UsageStore`, `UsageLedger`).
struct UsagePage: View {
  let fleet: FleetStore
  let actions: SessionActions
  let store: UsageStore
  let go: (Place) -> Void
  /// The day under the pointer, given only by a picture of the page.
  var pointed: Date?
  @AppStorage("usage.period") private var period = UsagePeriod.month
  @AppStorage("usage.measure") private var measure = UsageLedger.Measure.cost
  /// One machine, or nil for the whole fleet.
  @ViewState private var machine: String?
  @ViewState private var agent: String?
  @ViewState private var hovered: String?

  private struct Question: Equatable { let period: UsagePeriod; let machines: [String] }
  private var machines: [String] {
    let known = fleet.machines.map(\.machine)
    let all = known.contains(fleet.local) ? known : [fleet.local] + known
    return all.filter { !$0.isEmpty }
  }

  var body: some View {
    let answers = store.answers(period)
    let ledger = UsageLedger(answers.filter { machine == nil || $0.key == machine }.sorted { $0.key < $1.key }.map(\.value))
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        choices
        if ledger.slices.isEmpty {
          if answers.isEmpty, store.failures.isEmpty { ProgressView().frame(maxWidth: .infinity, minHeight: 320) }
          else if !answers.isEmpty { ContentUnavailableView("Nothing was used in this period", systemImage: "chart.xyaxis.line").frame(minHeight: 320) }
        } else { content(ledger) }
        notes(answers, ledger)
      }
      .padding(24).frame(maxWidth: 1120, alignment: .leading).frame(maxWidth: .infinity)
    }
    .task(id: Question(period: period, machines: machines)) {
      await store.follow(period, machines: machines, local: fleet.local, control: fleet.control)
    }
  }

  // MARK: What is looked at

  private var choices: some View {
    HStack(spacing: 12) {
      Picker("Period", selection: $period) { ForEach(UsagePeriod.allCases, id: \.self) { Text($0.title).tag($0) } }
        .pickerStyle(.segmented).labelsHidden().fixedSize()
      if !store.reading.isEmpty {
        ProgressView().controlSize(.small).help("Asking \(store.reading.sorted().formatted(.list(type: .and)))")
      }
      Spacer()
      if machines.count > 1 {
        Picker("Machine", selection: $machine) {
          Text("All Machines").tag(String?.none)
          Divider()
          ForEach(machines, id: \.self) { Text($0).tag(String?.some($0)) }
        }
        .labelsHidden().fixedSize()
      }
      Picker("Measure", selection: $measure) { Text("Cost").tag(UsageLedger.Measure.cost); Text("Tokens").tag(UsageLedger.Measure.tokens) }
        .pickerStyle(.segmented).labelsHidden().fixedSize()
    }
  }

  @ViewBuilder private func content(_ ledger: UsageLedger) -> some View {
    let agents = UsageLedger.groups(ledger.slices, by: measure, \.harness)
    // A chosen agent may have used nothing in another period.
    let chosen = agents.contains { $0.id == agent } ? agent : nil
    let shown = ledger.slices.filter { chosen == nil || $0.harness == chosen }
    let sum = UsageLedger.Sum(shown)
    let plans = UsagePlan.all(fleet.accounts, slices: ledger.slices, period: period)
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .top, spacing: 28) {
        summary(ledger, agents: agents, sum: sum, chosen: chosen, plans: plans).frame(width: 310)
        chart(ledger, agents: agents, chosen: chosen).frame(minWidth: 400)
      }
      VStack(alignment: .leading, spacing: 20) {
        summary(ledger, agents: agents, sum: sum, chosen: chosen, plans: plans)
        chart(ledger, agents: agents, chosen: chosen)
      }
    }
    UsageLastHour(store: store, machine: machine, measure: measure, fleet: fleet) { go(.session($0)) }
    if !plans.isEmpty { subscriptions(plans) }
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .top, spacing: 14) { totals(sum).frame(minWidth: 320); split(sum).frame(minWidth: 320) }.fixedSize(horizontal: false, vertical: true)
      VStack(spacing: 14) { totals(sum); split(sum) }
    }
    UsageBreakdown(slices: shown, measure: measure, isHourly: period.isHourly).usageCard()
  }

  // MARK: Its parts

  private func summary(_ ledger: UsageLedger, agents: [UsageLedger.Group], sum: UsageLedger.Sum, chosen: String?, plans: [UsagePlan]) -> some View {
    let conversations = chosen.map { ledger.conversations[$0] ?? 0 } ?? ledger.conversations.values.reduce(0, +)
    let whole = agents.reduce(0) { $0 + $1.sum.value(measure) }
    return VStack(alignment: .leading, spacing: 14) {
      VStack(alignment: .leading, spacing: 3) {
        if measure == .cost { Odometer(value: sum.cost, subject: [period.rawValue, machine ?? "", chosen ?? ""]) }
        else { Text(Amount.short(sum.tokens)).font(.system(size: 46, weight: .semibold, design: .rounded)).monospacedDigit().contentTransition(.numericText(value: sum.tokens)).animation(.snappy, value: sum.tokens) }
        Text("\(measure == .cost ? "at API prices" : "tokens") · \(Amount.count(conversations, "conversation"))").foregroundStyle(.secondary)
          .help("What these requests would cost, each at the price its maker publishes. Work under a subscription is not billed this way.")
      }
      VStack(spacing: 2) {
        ForEach(agents) { group in
          UsageAgentRow(
            group: group, whole: whole, measure: measure, conversations: ledger.conversations[group.id] ?? 0,
            isChosen: chosen == group.id, isDimmed: (hovered ?? chosen).map { $0 != group.id } ?? false,
            point: { hovered = $0 ? group.id : hovered == group.id ? nil : hovered },
            choose: { agent = chosen == group.id ? nil : group.id })
        }
      }
      .padding(.horizontal, -8)
    }
  }
  private func chart(_ ledger: UsageLedger, agents: [UsageLedger.Group], chosen: String?) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      UsageHeading("\(measure == .cost ? "Cost" : "Tokens") by \(period.isHourly ? "Hour" : "Day")")
      UsageChart(
        series: UsageLedger.series(ledger.slices, agents: agents.map(\.id), steps: period.steps(), measure: measure),
        measure: measure, period: period, lit: hovered ?? chosen, pointed: pointed)
        .frame(minHeight: 270, maxHeight: .infinity)
    }
  }

  private func subscriptions(_ plans: [UsagePlan]) -> some View {
    let priced = plans.filter { $0.price != nil }
    let (work, price) = (priced.reduce(0) { $0 + $1.work.cost }, priced.reduce(0) { $0 + ($1.price ?? 0) })
    return VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        UsageHeading("Subscriptions")
        if price > 0 {
          Text("\(Amount.money(work)) of work for \(Amount.plan(price)), \(Amount.times(work / price)) the price")
            .foregroundStyle(.secondary).monospacedDigit()
        }
      }
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 186), spacing: 14, alignment: .top)], spacing: 14) {
        ForEach(plans) { plan in
          UsagePlanCard(plan: plan, actions: actions, fleet: fleet)
        }
      }
    }
  }

  private func totals(_ sum: UsageLedger.Sum) -> some View {
    let sent = [.read, .cached, .kept].reduce(0) { $0 + (sum.kinds[$1] ?? 0) }
    return VStack(alignment: .leading, spacing: 11) {
      UsageHeading("Totals")
      UsageFact(title: "Tokens", value: Amount.short(sum.tokens))
      UsageFact(title: "Sent to models", value: Amount.short(sent), detail: "\(Amount.share(sum.kinds[.cached] ?? 0, of: sent)) from cache")
      UsageFact(title: "Written by models", value: Amount.short(sum.kinds[.written] ?? 0))
      UsageFact(title: "Saved by the cache", value: Amount.money(max(0, sum.saved)))
      if sum.paid > 0 { UsageFact(title: "Paid by the token", value: Amount.money(sum.paid), detail: "as the agent reported") }
    }
    .frame(maxHeight: .infinity, alignment: .top).usageCard()
  }
  private func split(_ sum: UsageLedger.Sum) -> some View {
    VStack(alignment: .leading, spacing: 13) {
      UsageHeading("\(measure == .cost ? "Cost" : "Tokens") by Type")
      UsageSplit(sum: sum, measure: measure)
    }
    .frame(maxHeight: .infinity, alignment: .top).usageCard()
  }

  /// Which prices were used, and everything the sums do not hold.
  @ViewBuilder private func notes(_ answers: [String: UsageAnswer], _ ledger: UsageLedger) -> some View {
    let looked = answers.filter { machine == nil || $0.key == machine }
    let unpriced = UsageLedger.groups(ledger.slices.filter { $0.cost == nil }, by: .tokens, \.model)
    VStack(alignment: .leading, spacing: 5) {
      ForEach(store.failures.filter { machine == nil || $0.key == machine }.sorted { $0.key < $1.key }, id: \.key) { name, reason in
        Label("Not in these numbers: \(reason.hasPrefix("\(name):") ? reason : "\(name): \(reason)")", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
      }
      ForEach(looked.filter { $0.value.whole.prices == nil && !$0.value.whole.buckets.isEmpty }.keys.sorted(), id: \.self) { name in
        Label("\(name) runs an older StitchMux, which counts tokens but does not price them", systemImage: "info.circle")
      }
      // A machine that did not answer at all is named above, and one that is older is named once.
      let silent = store.silent.keys.filter { store.failures[$0] == nil && answers[$0]?.whole.prices != nil && (machine == nil || $0 == machine) }.sorted()
      if !silent.isEmpty { Label("Not in the last hour: \(silent.formatted(.list(type: .and)))", systemImage: "info.circle").help(silent.compactMap { store.silent[$0] }.joined(separator: "\n")) }
      if !unpriced.isEmpty, looked.contains(where: { $0.value.whole.prices != nil }) {
        let names = unpriced.prefix(4).map(\.id).formatted(.list(type: .and))
        Label("Without a price: \(Amount.short(unpriced.reduce(0) { $0 + $1.sum.tokens })) tokens of \(names)\(unpriced.count > 4 ? " and \(unpriced.count - 4) more" : "")", systemImage: "info.circle")
      }
      if let date = looked.values.compactMap({ Time.date($0.whole.prices?.asOf) }).min() {
        Text("API prices of \(date.formatted(.dateTime.day().month(.wide).year())), in US dollars. A subscription is counted by the day, a month as thirty.")
      }
    }
    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
  }
}
