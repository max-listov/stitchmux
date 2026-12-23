import Foundation

/// The sums of the usage page, and the page's questions put to the invented daemon.
extension Checks {
  static func usage() {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    let now = calendar.date(from: DateComponents(year: 2026, month: 5, day: 20, hour: 15, minute: 40)) ?? .now
    func day(_ back: Int) -> Date { calendar.date(byAdding: .day, value: -back, to: calendar.startOfDay(for: now)) ?? now }
    func slice(_ agent: String, _ login: String?, _ date: Date, _ tokens: Double, _ cost: Double?, paid: Bool = false, machine: String = "desk") -> UsageLedger.Slice {
      .init(machine: machine, harness: agent, profile: login, model: "m", date: date, tokens: [.read: tokens], cost: cost,
            parts: paid ? nil : cost.map { [.read: $0] }, saved: 0, isPaid: paid)
    }

    let sum = UsageLedger.Sum([slice("claude", "a", day(0), 10, 3), slice("claude", "a", day(0), 5, nil), slice("opencode", nil, day(0), 1, 2, paid: true)])
    expect(sum.cost == 5 && sum.tokens == 16 && sum.unpriced == 5 && sum.paid == 2 && sum.unsplit == 2, "a price nobody knows is counted apart: \(sum)")

    expect(UsagePeriod.week.steps(now, calendar: calendar) == (0..<7).reversed().map(day), "a week is today and six days before it")
    let hours = UsagePeriod.day.steps(now, calendar: calendar)
    expect(hours.count == 24 && hours.last == calendar.date(from: DateComponents(year: 2026, month: 5, day: 20, hour: 15)), "the last hour is the one that runs")
    let line = UsageLedger.series([slice("codex", nil, day(1), 7, 1)], agents: ["codex"], steps: UsagePeriod.week.steps(now, calendar: calendar), measure: .tokens)
    expect(line.first?.points.map(\.value) == [0, 0, 0, 0, 0, 7, 0], "a day without work is a zero, not a gap")
    expect(["anthropic/claude-opus-5.5", "claude-opus-5-5-20251101", "claude-opus-5-5"].map(UsageLedger.Slice.name) == Array(repeating: "claude-opus-5-5", count: 3)
      && UsageLedger.Slice.name("openai/gpt-6.1-sol") == "gpt-6.1-sol", "one model has one name")
    expect(Amount.money(1234.5) == "$1,234" || Amount.money(1234.5) == "$1,235", "money is short: \(Amount.money(1234.5))")
    expect(Amount.money(0.004) == "<$0.01" && Amount.money(0) == "$0.00" && Amount.plan(19.99) == "$19.99" && Amount.plan(200) == "$200", "a little is not nothing")
    expect(UsagePeriod.week.recent(now, calendar: calendar) == day(0) && UsagePeriod.week.recent(day(0) + 1200, calendar: calendar) == day(1), "after midnight the day before is read once more")
    expect(UsagePeriod.day.recent(now, calendar: calendar) == day(0) + 14 * 3600, "and in a day the hour before")

    // The drums of $12.99 on the way to $13.00.
    let drums = { (cents: Double) in (0..<4).map { (Odometer.drum(cents, place: $0) * 100).rounded() / 100 } }
    expect(drums(1299) == [9, 9, 2, 1] && drums(1300) == [0, 0, 3, 1], "a drum at rest stands on its digit: \(drums(1299))")
    expect(drums(1299.5) == [9.5, 9.5, 2.5, 1] && drums(1298.5) == [8.5, 9, 2, 1], "and turns only as the ones below go over: \(drums(1299.5))")
    let turn = Odometer.Turn(from: 100, to: 300, start: now, length: 5)
    expect(turn.cents(now) == 100 && turn.cents(now + 2.5) == 200 && turn.cents(now + 9) == 300, "a sum is counted up to the next answer")

    expect(Odometer.length(from: 100, to: 160) == 5 && Odometer.length(from: 160, to: 100) == 0.5 && Odometer.length(from: 1_792_788, to: 2_131_025) == 0.5, "a machine that answers late is added at once")
    expect([0, 0.7, 1, 1.2, 38, 102, 700].map(UsageHour.round) == [1, 1, 1, 2, 50, 200, 1000], "a dial ends at a round number")
    expect(Amount.times(9.64) == "9.6×" && Amount.times(7) == "7×" && Amount.times(32.4) == "32×", "how many times")
  }

  @MainActor static func usagePlans() async throws {
    let fleet = FleetStore()
    fleet.start()
    await wait("the accounts arrive") { fleet.loaded && !fleet.accounts.isEmpty }
    let store = UsageStore()
    let following = Task { await store.follow(.month, machines: fleet.machines.map(\.machine), local: fleet.local, control: fleet.control) }
    await wait("every machine answers or is named") { store.answers(.month).count == 2 && store.failures.count == 1 && store.reading.isEmpty }
    await wait("and tells its last hour or is named") { store.paces().count == 2 && store.silent.count == 1 }
    following.cancel()
    let hour = UsageHour(store.paces(), measure: .cost)
    expect(hour.spenders.map(\.session) == ["checkout-flow", "atlas-tiles", "catalog-search", "nightly-reports", nil, nil], "who spends the most is first, on any machine: \(hour.spenders.map(\.id))")
    expect(abs(hour.total - hour.spenders.reduce(0) { $0 + $1.value }) < 0.01 && hour.speed > hour.total && hour.limit >= hour.speed, "the hour is what they spent, and its end was fast")
    expect(hour.spenders.last?.isPriced == false && fleet.session("server:nightly-reports") != nil, "a model without a price is not free, and a row opens its session")

    // The last piece takes the place of what it was, and the rest of the period stays.
    if var answer = store.answers(.month)["desk"], let last = UsageLedger([answer]).slices.map(\.date).max() {
      let before = UsageLedger([answer]).slices
      answer.recent = try await fleet.control.usage(since: last, hourly: false, upToNow: true)
      let after = UsageLedger([answer]).slices
      let (was, now): (Double, Double) = (UsageLedger.Sum(before).cost, UsageLedger.Sum(after).cost)
      expect(before.count == after.count && abs(was - now) < 0.01, "nothing is counted twice or lost: \(before.count), \(after.count)")
    } else { expect(false, "this Mac has days") }
    expect(store.failures["laptop"]?.contains("17 seconds") == true, "the one that did not answer says why: \(store.failures)")

    let ledger = UsageLedger(store.answers(.month).values)
    expect(Set(ledger.slices.map(\.machine)) == ["desk", "server"], "both machines are in the sums")
    func plans() -> [String: UsagePlan] {
      var named: [String: UsagePlan] = [:]
      for plan in UsagePlan.all(fleet.accounts, slices: ledger.slices, period: .month) { named[plan.id] = plan }
      return named
    }
    func work(_ agent: String, _ login: String, since: Date = .distantPast) -> Double {
      ledger.slices.filter { $0.harness == agent && $0.profile == login && !$0.isPaid && $0.date >= since }.reduce(0) { $0 + ($1.cost ?? 0) }
    }
    expect(ledger.slices.contains { $0.harness == "claude" && $0.isPaid }, "some work under a login was paid by the token")
    func near(_ one: Double?, _ other: Double) -> Bool { one.map { abs($0 - other) < 0.01 } ?? false }
    let (mine, young) = (plans()["claude:work@example.com"], plans()["claude:personal@example.com"])
    expect(near(mine?.work.cost, work("claude", "default")) && near(mine?.price, 200) && mine?.isWhole == true, "a subscription has the work of its logins on every machine")
    let began = Calendar.current.startOfDay(for: Time.date(young?.account.subscribedAt ?? nil) ?? .distantFuture)
    expect(young?.days == 18 && near(young?.price, 120) && near(young?.work.cost, work("claude", "personal", since: began)) && young?.isWhole == false,
           "a young one is counted from its first day: \(young?.days ?? 0) days, \(young?.price ?? 0)")

    let maps = "antigravity:maps@example.com"
    expect(plans()[maps]?.price == nil && plans()[maps]?.account.monthlyUsdOptions == [99.99, 199.99], "a name with several prices has none until somebody says")
    try await fleet.control.setPrice(199.99, of: maps)
    await fleet.refreshed()
    expect(near(plans()[maps]?.price, 199.99) && plans()[maps]?.account.monthlyUsdSource == .set, "and then has that one")
    try await fleet.control.setPrice(nil, of: maps)
  }
  /// A page is left as it was, and one that nobody looks at asks for nothing.
  @MainActor static func keepsPages() async {
    let suite = "StitchMux.Checks"
    let memory = UserDefaults(suiteName: suite) ?? .standard
    memory.removePersistentDomain(forName: suite)
    defer { memory.removePersistentDomain(forName: suite) }
    let fleet = FleetStore()
    fleet.start()
    await wait("the fleet arrives") { fleet.loaded && !fleet.sessions.isEmpty }
    let main = MainWindow(fleet: fleet, notifier: Notifier(), navigation: Navigation(defaults: memory))
    HiddenScreen.show(main.prepare())
    main.go(.usage)
    await wait("usage is read") { !UsagePeriod.allCases.allSatisfy { main.usage.answers($0).isEmpty } }
    let shown = main.shown
    main.go(.accounts)
    // What was already asked for may still be on its way.
    try? await Task.sleep(for: .milliseconds(300))
    let asked = main.usage.asked
    try? await Task.sleep(for: UsageStore.pulse + .seconds(1.5))
    expect(main.usage.asked == asked, "a page that was left asks for nothing: \(asked) → \(main.usage.asked)")
    main.go(.usage)
    expect(main.shown === shown, "it is the same page when one comes back")
    await wait("and goes on asking") { main.usage.asked > asked }
    main.close()
  }
}
