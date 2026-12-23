import Foundation

/// What the agents of the fleet used, in the slices the daemons answer with, and every sum the page
/// shows. The money is the daemons' own: they price each request, this only adds.
struct UsageLedger: Equatable {
  enum Measure: String, CaseIterable { case cost, tokens }
  /// Kinds of tokens, each with a price of its own.
  enum Kind: String, CaseIterable {
    case cached, kept, read, written
    var title: String { switch self { case .cached: "Read from cache"; case .kept: "Written to cache"; case .read: "Read anew"; case .written: "Written" } }
  }

  struct Slice: Equatable {
    let machine: String
    let harness: String
    /// What its machine calls the login it was used under.
    let profile: String?
    let model: String
    let date: Date
    let tokens: [Kind: Double]
    /// Nil where nobody publishes a price, or its machine does not price yet.
    let cost: Double?
    /// The cost by kind; nil where the agent reported one sum.
    let parts: [Kind: Double]?
    let saved: Double
    /// The agent reported this money itself: it is paid by the token, not by a subscription.
    let isPaid: Bool
    var total: Double { tokens.values.reduce(0, +) }
  }

  struct Sum: Equatable {
    var cost = 0.0, tokens = 0.0, saved = 0.0, paid = 0.0
    /// Tokens whose price is not known, which is not the same as free.
    var unpriced = 0.0
    var kinds: [Kind: Double] = [:], parts: [Kind: Double] = [:]
    var unsplit: Double { max(0, cost - parts.values.reduce(0, +)) }
    func value(_ measure: Measure) -> Double { measure == .cost ? cost : tokens }

    init() {}
    init(_ slices: some Sequence<Slice>) { for slice in slices { add(slice) } }
    mutating func add(_ slice: Slice) {
      tokens += slice.total
      saved += slice.saved
      kinds.merge(slice.tokens, uniquingKeysWith: +)
      guard let cost = slice.cost else {
        unpriced += slice.total
        return
      }
      self.cost += cost
      if slice.isPaid { paid += cost }
      parts.merge(slice.parts ?? [:], uniquingKeysWith: +)
    }
  }

  struct Group: Identifiable, Equatable {
    let id: String
    let sum: Sum
  }
  struct Point: Identifiable, Equatable {
    let date: Date
    let value: Double
    var id: Date { date }
  }
  struct Series: Identifiable, Equatable {
    let id: String
    let points: [Point]
  }

  private(set) var slices: [Slice] = []
  /// Conversations by agent. One conversation counts once a machine, however many days it took.
  private(set) var conversations: [String: Int] = [:]

  init(_ answers: some Sequence<UsageAnswer>) {
    for answer in answers {
      for provider in answer.whole.providers { conversations[provider.provider.rawValue, default: 0] += Int(provider.distinctSessions) }
      guard let recent = answer.recent, let since = Time.date(recent.since) else {
        slices += Self.slices(answer.whole)
        continue
      }
      // The last piece takes the place of what it was then.
      slices += Self.slices(answer.whole).filter { $0.date < since } + Self.slices(recent)
    }
  }
  private static func slices(_ answer: UsageSummary) -> [Slice] {
    let profiles = Dictionary(answer.sources.map { ($0.fingerprint, $0.profileLabel) }, uniquingKeysWith: { first, _ in first })
    return answer.buckets.compactMap { Slice($0, machine: answer.machine, profile: profiles[$0.sourceFingerprint]) }
  }

  /// Sums by whatever a slice is told apart by, the largest first.
  static func groups(_ slices: [Slice], by measure: Measure, _ key: (Slice) -> String) -> [Group] {
    var sums: [String: Sum] = [:]
    for slice in slices where slice.total > 0 { sums[key(slice), default: Sum()].add(slice) }
    return sums.map { Group(id: $0.key, sum: $0.value) }
      .sorted { ($0.sum.value(measure), $0.sum.tokens, $1.id) > ($1.sum.value(measure), $1.sum.tokens, $0.id) }
  }

  /// A line for each agent over every step of the period: a day without work is a zero, not a gap.
  static func series(_ slices: [Slice], agents: [String], steps: [Date], measure: Measure) -> [Series] {
    var sums: [String: [Date: Double]] = [:]
    for slice in slices { sums[slice.harness, default: [:]][slice.date, default: 0] += measure == .cost ? slice.cost ?? 0 : slice.total }
    return agents.map { agent in Series(id: agent, points: steps.map { Point(date: $0, value: sums[agent]?[$0] ?? 0) }) }
  }
}

/// The time the page looks at.
enum UsagePeriod: String, CaseIterable {
  case day, week, month, quarter
  var title: String { switch self { case .day: "24 Hours"; case .week: "7 Days"; case .month: "30 Days"; case .quarter: "90 Days" } }
  var days: Int { switch self { case .day: 1; case .week: 7; case .month: 30; case .quarter: 90 } }
  var isHourly: Bool { self == .day }

  func start(_ now: Date = .now, calendar: Calendar = .current) -> Date {
    if isHourly { return calendar.dateInterval(of: .hour, for: now.addingTimeInterval(-23 * 3600))?.start ?? now }
    return calendar.date(byAdding: .day, value: 1 - days, to: calendar.startOfDay(for: now)) ?? now
  }
  /// Where the last piece of the period begins. The step before this one is in it for an hour more:
  /// an answer that took long is written down after the step it began in.
  func recent(_ now: Date = .now, calendar: Calendar = .current) -> Date {
    let before = now.addingTimeInterval(-3600)
    return max(start(now, calendar: calendar), isHourly ? calendar.dateInterval(of: .hour, for: before)?.start ?? before : calendar.startOfDay(for: before))
  }
  func steps(_ now: Date = .now, calendar: Calendar = .current) -> [Date] {
    let start = start(now, calendar: calendar)
    return (0..<(isHourly ? 24 : days)).compactMap { calendar.date(byAdding: isHourly ? .hour : .day, value: $0, to: start) }
  }
}

extension UsageLedger.Slice {
  init?(_ bucket: UsageBucket, machine: String, profile: String?) {
    let days = Date.ISO8601FormatStyle(timeZone: .current).year().month().day()
    guard let date = bucket.hourStart.flatMap(Time.date) ?? (try? Date(bucket.day, strategy: days)) else { return nil }
    let totals = bucket.totals
    self.init(
      machine: machine, harness: bucket.provider.rawValue, profile: profile,
      model: Self.name(bucket.rateModel ?? bucket.model), date: date,
      tokens: [
        .read: Double(totals.uncachedInputTokens), .cached: Double(totals.cachedInputTokens),
        .kept: Double(totals.cacheCreationTokens), .written: Double(totals.outputTokens),
      ],
      cost: bucket.costUsd ?? bucket.reportedCostUsd,
      parts: bucket.cost.map { [.read: $0.inputUsd, .cached: $0.cacheReadUsd, .kept: $0.cacheWriteUsd, .written: $0.outputUsd] },
      saved: bucket.cacheSavedUsd ?? 0, isPaid: bucket.reportedCostUsd != nil)
  }

  /// One model under one name: agents write it with a maker, with dots, or with the day it came out.
  static func name(_ model: String) -> String {
    let own = model.split(separator: "/").last.map(String.init) ?? model
    guard own.hasPrefix("claude") else { return own }
    return own.replacing(".", with: "-").replacing(#/-\d{8}$/#, with: "")
  }
}

/// The work done under one subscription, beside what the subscription cost over the same days.
struct UsagePlan: Identifiable {
  let account: Account
  let work: UsageLedger.Sum
  /// The days of the period the subscription covers.
  let days: Int
  /// The subscription is older than the period.
  let isWhole: Bool
  var id: String { account.id }
  /// A month is counted as thirty days. Nil while nobody has said what the plan costs.
  var price: Double? { (account.monthlyUsd ?? nil).map { $0 * Double(days) / 30 } }
  var times: Double? { price.flatMap { $0 > 0 ? work.cost / $0 : nil } }

  /// Which agent spends a vendor's subscription.
  private static let agents = ["claude": "claude", "chatgpt": "codex", "openai": "codex", "antigravity": "antigravity"]

  static func all(_ accounts: [Account], slices: [UsageLedger.Slice], period: UsagePeriod, now: Date = .now, calendar: Calendar = .current) -> [UsagePlan] {
    accounts.compactMap { account in
      guard let agent = agents[account.provider ?? ""] else { return nil }
      let logins = Set(account.profiles.map { "\($0.machine)/\($0.name ?? $0.profile)" })
      let start = period.start(now, calendar: calendar)
      // What was done under this login before the subscription began was not done under it.
      let since = Time.date(account.subscribedAt ?? nil).map { max(start, calendar.startOfDay(for: $0)) } ?? start
      let work = UsageLedger.Sum(slices.filter { slice in
        slice.harness == agent && !slice.isPaid && slice.date >= since && logins.contains("\(slice.machine)/\(login(slice.profile))")
      })
      guard work.tokens > 0 || !logins.isEmpty else { return nil }
      let days = period.isHourly ? 1 : (calendar.dateComponents([.day], from: since, to: calendar.startOfDay(for: now)).day ?? 0) + 1
      return UsagePlan(account: account, work: work, days: max(1, min(period.days, days)), isWhole: since == start)
    }
    .sorted { ($0.work.cost, $1.id) > ($1.work.cost, $0.id) }
  }
  /// Codex keeps the conversations it archived in a folder of their own, under the same login.
  private static func login(_ profile: String?) -> String { profile == nil || profile == "archived" ? "default" : profile! }
}
