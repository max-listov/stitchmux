import Foundation
import Observation

/// Usage as each machine of the fleet answers for itself. This Mac answers at once and the others as
/// they can: a sum grows while it is being read, and says who is still missing.
///
/// A period is read whole once in a while; in between only its last piece is, which is where the
/// agents write, so that the sum moves while somebody looks at it.
@MainActor @Observable
final class UsageStore {
  /// By period, so that going back to one shows it at once.
  private var known: [UsagePeriod: [String: UsageAnswer]] = [:]
  private var hours: [String: UsagePace] = [:]
  private(set) var failures: [String: String] = [:]
  /// Why a machine is missing from the last hour, which an older one does not know how to tell.
  private(set) var silent: [String: String] = [:]
  /// Whose period is being read and has not been shown before.
  private(set) var reading: Set<String> = []
  /// Nobody reads a page behind other windows, and nothing is asked for it.
  @ObservationIgnored var isSeen: () -> Bool = { true }
  @ObservationIgnored private(set) var asked = 0

  nonisolated static let pulse = Duration.seconds(5)
  private static let distantPulse = Duration.seconds(30)
  private static let whole: TimeInterval = 600

  func answers(_ period: UsagePeriod) -> [String: UsageAnswer] { known[period] ?? [:] }
  /// The hours read lately: an old one is not the last one.
  func paces(_ now: Date = .now) -> [UsagePace] {
    hours.values.filter { Time.date($0.until).map { now.timeIntervalSince($0) < 180 } ?? false }.sorted { $0.machine < $1.machine }
  }

  /// Reads every machine, each at its own pace, until the page looks at something else.
  func follow(_ period: UsagePeriod, machines: [String], local: String, control: Control) async {
    (failures, silent, reading) = ([:], [:], [])
    await withTaskGroup { group in
      for machine in machines {
        group.addTask { await self.follow(period, machine, isLocal: machine == local, control: control) }
        group.addTask { await self.pace(machine, isLocal: machine == local, control: control) }
      }
    }
  }

  private func follow(_ period: UsagePeriod, _ machine: String, isLocal: Bool, control: Control) async {
    var readWhole: Date?
    while await isWanted() {
      asked += 1
      let now = Date.now
      let isWhole = readWhole.map { now.timeIntervalSince($0) > Self.whole || period.start($0) != period.start(now) } ?? true
      do {
        if isWhole {
          try await read(period, machine, isLocal: isLocal, control: control)
          readWhole = now
        } else {
          let recent = try await control.usage(since: period.recent(now), hourly: period.isHourly, machine: isLocal ? nil : machine, upToNow: true)
          if !recent.refreshing { known[period]?[machine]?.recent = recent }
        }
        if failures[machine] != nil { failures[machine] = nil }
      } catch { if !Task.isCancelled { failures[machine] = Trouble.text(error) } }
      try? await Task.sleep(for: isLocal ? Self.pulse : failures[machine] == nil ? Self.distantPulse : .seconds(60))
    }
  }

  /// Waits until the page is seen. False when it is left.
  private func isWanted() async -> Bool {
    while !Task.isCancelled, !isSeen() { try? await Task.sleep(for: .seconds(1)) }
    return !Task.isCancelled
  }

  private func read(_ period: UsagePeriod, _ machine: String, isLocal: Bool, control: Control) async throws {
    if known[period]?[machine] == nil { reading.insert(machine) }
    defer { reading.remove(machine) }
    while !Task.isCancelled {
      let answer = try await control.usage(since: period.start(), hourly: period.isHourly, machine: isLocal ? nil : machine)
      // A daemon counts in the background; what it says grows until it is done. What was known before
      // is more than the beginning of that.
      if !answer.refreshing || known[period]?[machine]?.whole.refreshing ?? true {
        known[period, default: [:]][machine] = UsageAnswer(whole: answer)
      }
      guard answer.refreshing else { return }
      try await Task.sleep(for: .milliseconds(max(isLocal ? 500 : 5000, answer.retryAfterMs ?? 2000)))
    }
  }

  private func pace(_ machine: String, isLocal: Bool, control: Control) async {
    while await isWanted() {
      asked += 1
      do {
        hours[machine] = try await control.pace(machine: isLocal ? nil : machine)
        if silent[machine] != nil { silent[machine] = nil }
      } catch { if !Task.isCancelled { silent[machine] = Trouble.text(error) } }
      try? await Task.sleep(for: isLocal ? Self.pulse : silent[machine] == nil ? Self.distantPulse : .seconds(300))
    }
  }
}

/// A period as a machine told it, and its last piece as it was told since.
struct UsageAnswer {
  let whole: UsageSummary
  var recent: UsageSummary?
}
