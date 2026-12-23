import Foundation

/// Times and quantities as a reader sees them.
enum Time {
  /// Parsing the contract's own timestamps. Both kinds occur: with a fraction of a second and without.
  static func date(_ text: String?) -> Date? {
    guard let text else { return nil }
    return (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
      ?? (try? Date(text, strategy: .iso8601))
  }
  static func iso(_ date: Date) -> String {
    date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
  }

  /// The two largest units: `3d 4h`, `12m`, `now`.
  static func span(_ seconds: Double) -> String {
    let minutes = Int(max(0, seconds) / 60)
    if minutes < 1 { return "now" }
    if minutes < 60 { return "\(minutes)m" }
    let hours = minutes / 60
    if hours < 24 { return hours < 6 && minutes % 60 > 0 ? "\(hours)h \(minutes % 60)m" : "\(hours)h" }
    let days = hours / 24
    return days < 7 && hours % 24 > 0 ? "\(days)d \(hours % 24)h" : "\(days)d"
  }
  /// How long something runs, to the second: `49s`, `16m 49s`, `1h 13m 0s`.
  static func running(_ seconds: Double) -> String {
    let all = Int(max(0, seconds))
    let (hours, minutes) = (all / 3600, all / 60 % 60)
    return (hours > 0 ? "\(hours)h " : "") + (all >= 60 ? "\(minutes)m " : "") + "\(all % 60)s"
  }
  /// Until a moment, by its largest unit once that is days: `6d`, `3h 20m`, `1m`.
  static func left(until date: Date, now: Date = .now) -> String {
    let seconds = date.timeIntervalSince(now)
    return seconds >= 86_400 ? "\(Int(seconds / 86_400))d" : span(max(60, seconds))
  }
  static func ago(_ date: Date, now: Date = .now) -> String { span(now.timeIntervalSince(date)) }

  /// The clock today, the day before that.
  static func stamp(_ date: Date, now: Date = .now) -> String {
    Calendar.current.isDate(date, inSameDayAs: now)
      ? date.formatted(date: .omitted, time: .shortened)
      : date.formatted(.dateTime.day().month(.abbreviated).hour().minute())
  }
  /// The day by the word one would use for it; its year only where that is not this one.
  static func day(_ date: Date, now: Date = .now) -> String {
    let calendar = Calendar.current
    if calendar.isDate(date, inSameDayAs: now) { return "Today" }
    if let before = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: before) { return "Yesterday" }
    let style = Date.FormatStyle.dateTime.weekday(.wide).day().month(.wide)
    return date.formatted(calendar.isDate(date, equalTo: now, toGranularity: .year) ? style : style.year())
  }
}

enum Amount {
  /// `$`, never `US$`: every sum of the app is in one currency.
  private static let usd = FloatingPointFormatStyle<Double>.Currency(code: "USD").presentation(.narrow)
  /// `84k`, `1.2M`: a token count nobody reads to the last digit.
  static func short(_ value: Double) -> String {
    switch value {
    case ..<1000: return Int(value).formatted()
    case ..<999_500: return "\(Int((value / 1000).rounded()))k"
    case ..<999_500_000: return (value / 1_000_000).formatted(.number.precision(.fractionLength(0...1))) + "M"
    default: return (value / 1_000_000_000).formatted(.number.precision(.fractionLength(0...2))) + "B"
    }
  }
  static func dollars(_ value: Double) -> String { value.formatted(usd) }
  static func wholeDollars(_ value: Double) -> String { value.formatted(usd.precision(.fractionLength(value < 10 && value != value.rounded() ? 1 : 0))) }
  /// The price of a plan as it is sold: `$20`, `$19.99`.
  static func plan(_ value: Double) -> String { value.formatted(usd.precision(.fractionLength(value == value.rounded() ? 0 : 2))) }
  /// Cents only where they are a part worth reading.
  static func money(_ value: Double) -> String {
    if value > 0, value < 0.01 { return "<$0.01" }
    return value < 100 ? dollars(value) : value.formatted(usd.precision(.fractionLength(0)))
  }
  /// How many times over: `9.6×`, `32×`.
  static func times(_ value: Double) -> String { "\(value.formatted(.number.precision(.fractionLength(0...(value < 10 ? 1 : 0)))))×" }
  static func share(_ part: Double, of whole: Double) -> String {
    guard whole > 0 else { return "—" }
    let share = part / whole
    return share > 0 && share < 0.001 ? "<0.1%" : share.formatted(.percent.precision(.fractionLength(share < 0.1 ? 1 : 0)))
  }
  static func bytes(_ value: Int64) -> String { value.formatted(.byteCount(style: .memory)) }
  static func count(_ value: some BinaryInteger, _ one: String, _ many: String? = nil) -> String {
    "\(Int(value).formatted()) \(value == 1 ? one : many ?? one + "s")"
  }
}

/// A path inside the home directory starts with `~`.
func shortPath(_ path: String) -> String {
  let parts = path.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: true)
  guard path.hasPrefix("/"), parts.count >= 2, parts[0] == "Users" || parts[0] == "home" else { return path }
  return parts.count == 2 ? "~" : "~/\(parts[2])"
}
