import SwiftUI

/// What a person can do about a session, whatever its agent is busy with. The order is the order
/// of attention; the rules are those of the terminal dashboard.
enum Presence: String, CaseIterable, Sendable {
  case asks, blocked, working, background, idle, sleeping, stopped, archived

  var title: String {
    switch self {
    case .asks: "Needs an answer"
    case .blocked: "Blocked"
    case .working: "Working"
    case .background: "Running in background"
    case .idle: "Idle"
    case .sleeping: "Sleeping"
    case .stopped: "Stopped"
    case .archived: "Archived"
    }
  }
  var color: Color {
    switch self {
    case .asks: .orange
    case .blocked: .red
    case .working, .background: .blue
    case .idle: .green
    case .sleeping: .indigo
    case .stopped, .archived: .secondary
    }
  }
  var symbol: String {
    switch self {
    case .asks: "questionmark.circle.fill"
    case .blocked: "exclamationmark.octagon.fill"
    case .working, .background: "circle.dotted.circle"
    case .idle: "circle.fill"
    case .sleeping: "moon.fill"
    case .stopped: "circle"
    case .archived: "archivebox"
    }
  }
  /// Everything awake shares one rank: a session that starts a turn must not jump up the list.
  var rank: Int {
    switch self {
    case .asks, .blocked, .working, .background, .idle: 0
    case .sleeping: 1
    case .stopped: 2
    case .archived: 3
    }
  }

  /// Something goes on: its turn, or what it started and waits for.
  var isBusy: Bool { self == .working || self == .background }

  static func of(_ row: SessionRow, live: ControlRow?) -> Presence {
    // Out of service first: why it was blocked needs nobody's attention once it is parked.
    if row.archived, !row.running { return .archived }
    if row.lifecycleError != nil || live?.state == .blocked { return .blocked }
    let state = live?.state.rawValue ?? row.state
    if row.atPrompt != nil || row.waitingFor != nil || ["prompt", "waiting-approval", "waiting-input"].contains(state) {
      return .asks
    }
    if row.sleeping, !row.running { return .sleeping }
    if !row.running { return .stopped }
    if ["working", "compacting"].contains(state) { return .working }
    return (live?.ongoing ?? row.ongoing)?.isEmpty == false ? .background : .idle
  }
}

extension API.OngoingWork {
  /// A run that failed is told, and is over.
  private var going: [API.SessionRun] { measured.filter { $0.state != .failed } }
  /// A release first: the runs of its session are parts of it.
  var measured: [API.SessionRun] { (releases ?? []) + (runs ?? []) }
  var isEmpty: Bool { (background ?? []).isEmpty && going.isEmpty }
  /// When the first of it began.
  var since: Date? { ((background ?? []).map(\.startedAt) + going.map(\.startedAt)).compactMap { Time.date($0) }.min() }

  /// The most telling of it, for a line in a list: a release, a run that measures itself, one that does not,
  /// then one in line, then what was left in the background. Nil when nothing goes on.
  var brief: OngoingBrief? {
    let going = going
    let left = (background ?? []).filter { work in !going.contains { $0.workId == work.id } }
    let running = going.filter { $0.state == .running }
    let run = running.first { $0.isRelease || $0.percent != nil } ?? running.first ?? going.first
    guard let name = run?.name ?? left.first?.title else { return nil }
    let figures = run?.state == .waiting ? "waits" + (run?.place.map { ", no. \(Int($0))" } ?? "") : run?.percent.map { "\(Int($0))%" } ?? (run?.isRelease == true ? run?.stage : nil)
    return OngoingBrief(name: name, figures: figures, more: going.count + left.count - 1)
  }
}

extension API.SessionRun {
  var isRelease: Bool { kind == "release" }
  /// `gate` of `shop-gate`, `Release 1.2.0` of `shop 1.2.0`: the session stands beside its project already.
  var name: String {
    let own = (project ?? "") + (isRelease ? " " : "-")
    let short = project != nil && label.hasPrefix(own) && label.count > own.count ? String(label.dropFirst(own.count)) : label
    return isRelease ? "Release \(short)" : short
  }
  /// `11/15`: the steps that are done. The stages of a release go one after another, so `3/10` is the one it is at.
  var stage: String? {
    guard let done = completedSteps, let all = totalSteps, all > 1 else { return nil }
    return "\(Int(isRelease ? min(done + 1, all) : done))/\(Int(all))"
  }
  /// What its bar shows. Nobody measures the time of a release, so its bar is of its stages.
  var share: Double? {
    if let percent { return percent / 100 }
    guard isRelease, state == .running, let done = completedSteps, let all = totalSteps, all > 1 else { return nil }
    return Double(done) / Double(all)
  }
}

/// `gate · 78% +2`. The name is what gives way in a narrow place.
struct OngoingBrief: Equatable {
  let name: String
  let figures: String?
  let more: Int
  var text: String { name + tail }
  var tail: String { (figures.map { " · \($0)" } ?? "") + (more > 0 ? " +\(more)" : "") }
}

/// The state of a session in a word or two: what it asks, what runs for it, or how it is.
struct StateText: View {
  let session: Session
  var body: some View {
    if session.question == nil, let brief = session.brief {
      HStack(spacing: 0) {
        Text(brief.name).lineLimit(1).truncationMode(.tail)
        Text(brief.tail).monospacedDigit().fixedSize()
      }
      .accessibilityElement(children: .ignore).accessibilityLabel(session.stateText)
    } else { Text(session.stateText).lineLimit(1) }
  }
}

struct PresenceDot: View {
  let presence: Presence
  var size: CGFloat = 8

  var body: some View {
    Group {
      if presence.isBusy { ActivityDots() } else {
        Image(systemName: presence.symbol).font(.system(size: size, weight: .semibold)).foregroundStyle(presence.color)
      }
    }
    .frame(width: size + 6, height: size + 6)
    .accessibilityElement().accessibilityLabel(presence.title)
  }
}
