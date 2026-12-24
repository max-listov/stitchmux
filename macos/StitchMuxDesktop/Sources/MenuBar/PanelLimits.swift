import SwiftUI

/// How much is left on the accounts, at the top of the panel: a ring each, of the window that ends
/// first. All windows of an account are shown when it is asked about.
struct PanelLimits: View {
  let standings: [AccountStanding]
  @ViewState private var opened: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0, alignment: .top), count: min(6, max(1, standings.count))), spacing: 10) {
        ForEach(standings) { standing in
          Button { opened = opened == standing.id ? nil : standing.id } label: { AccountRing(standing: standing) }
            .buttonStyle(.plain).opacity(opened == nil || opened == standing.id ? 1 : 0.45)
            .help(standing.account.label)
        }
      }
      if let standing = standings.first(where: { $0.id == opened }) {
        Divider().padding(.vertical, 9)
        AccountLimitsRow(standing: standing)
      }
    }
    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
    .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 12, style: .continuous))
  }
}

private struct AccountRing: View {
  let standing: AccountStanding
  var body: some View {
    let tightest = standing.tightest
    VStack(spacing: 4) {
      ZStack {
        // Dashed is not read: that is not the same as free.
        Circle().stroke(.quaternary, style: StrokeStyle(lineWidth: 3, dash: tightest == nil || standing.isSignedOut ? [2, 3] : []))
        if let tightest, !standing.isSignedOut {
          Circle().trim(from: 0, to: min(1, max(0.02, tightest.percent / 100)))
            .stroke(Meter.color(tightest.percent), style: StrokeStyle(lineWidth: 3, lineCap: .round)).rotationEffect(.degrees(-90))
        }
        AgentIcon(name: standing.account.provider, size: 14)
      }
      .frame(width: 29, height: 29).padding(1.5)
      Text(standing.account.label.split(separator: "@").first.map(String.init) ?? standing.account.label)
        .font(.system(size: 10, weight: standing.working > 0 ? .semibold : .regular)).lineLimit(1).truncationMode(.tail)
      note(tightest).font(.system(size: 10)).monospacedDigit().lineLimit(1)
    }
    .frame(maxWidth: .infinity).contentShape(.rect)
    .accessibilityElement(children: .combine)
  }
  /// How much is used, or when an account that has run out comes back.
  private func note(_ window: API.AccountWindow?) -> Text {
    if standing.isSignedOut { return Text("signed out").foregroundStyle(.orange) }
    guard let window else { return Text("not read").foregroundStyle(.tertiary) }
    guard window.percent >= 100, let reset = Time.date(window.resetsAt) else {
      return Text("\(Int(window.percent))%").foregroundStyle(window.percent >= 100 ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
    }
    return Text("in \(Time.left(until: reset))").foregroundStyle(.red)
  }
}

extension Account {
  private static let providers = ["claude", "chatgpt", "antigravity"]
  /// Where its provider stands among the others, the same on every page.
  var place: Int { Self.providers.firstIndex { $0 == provider } ?? Self.providers.count }
}

/// An account in the panel: which of its windows are worth a line there.
struct AccountStanding: Identifiable {
  let account: Account
  let working: Int
  let awake: Int
  let windows: [API.AccountWindow]
  /// The one its ring shows.
  let tightest: API.AccountWindow?
  /// Nobody can work on it until somebody signs in.
  let isSignedOut: Bool
  var id: String { account.id }

  static func all(_ accounts: [Account], sessions: [Session], now: Date = .now) -> [AccountStanding] {
    let known = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return accounts.compactMap { account -> AccountStanding? in
      let own = account.sessions.compactMap { known[$0] }
      let awake = own.filter { $0.row.running && !$0.row.sleeping }.count
      let live = (account.limits?.windows ?? []).filter { !$0.isOver(at: now) }.sorted { $0.percent > $1.percent }
      let windows = awake > 0 ? Array(live.prefix(3)) : live.tightest.map { $0.percent >= 80 ? [$0] : [] } ?? []
      guard awake > 0 || !windows.isEmpty else { return nil }
      let places = account.profiles.filter { $0.sessions > 0 }
      return AccountStanding(account: account, working: own.filter(\.presence.isBusy).count, awake: awake, windows: windows, tightest: live.tightest,
                             isSignedOut: !places.isEmpty && places.allSatisfy { $0.signedOutAt != nil })
    }
    // Those of one provider stand together, the busiest of them first.
    .sorted {
      let (left, right) = ($0.account.place, $1.account.place)
      return left == right ? ($0.working, $0.awake, $1.account.label) > ($1.working, $1.awake, $0.account.label) : left < right
    }
  }
}

struct AccountLimitsRow: View {
  let standing: AccountStanding
  var body: some View {
    let account = standing.account
    HStack(alignment: .top, spacing: 7) {
      AgentIcon(name: account.provider, size: 13).padding(.top, 1)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(account.label).lineLimit(1).truncationMode(.middle)
          Spacer(minLength: 4)
          Text(standing.working > 0 ? "\(standing.working) working" : standing.awake > 0 ? "\(standing.awake) awake" : "not in use")
            .font(.system(size: 11)).foregroundStyle(.tertiary)
        }
        LimitLines(limits: account.limits, windows: standing.windows)
      }
    }
    .font(.system(size: 12))
  }
}

/// The windows of a plan, a line each: what is used and when it starts again.
struct LimitLines: View {
  let limits: API.AccountLimits?
  let windows: [API.AccountWindow]
  var body: some View {
    ForEach(windows, id: \.key) { window in
      HStack(spacing: 7) {
        // "Gemini Models" is "Gemini" where every letter counts.
        Text(window.title.hasSuffix(" Models") ? String(window.title.dropLast(7)) : window.title).lineLimit(1)
        Spacer(minLength: 4)
        if let reset = Time.date(window.resetsAt) {
          Text("resets in \(Time.left(until: reset))").foregroundStyle(.tertiary).lineLimit(1).fixedSize().help(Time.stamp(reset))
        }
        Meter(percent: window.percent, width: 34)
        Text("\(Int(window.percent))%").monospacedDigit().frame(width: 34, alignment: .trailing)
      }
      .font(.system(size: 11)).foregroundStyle(.secondary)
    }
    if windows.isEmpty { Text(missing).font(.system(size: 11)).foregroundStyle(.secondary) }
  }
  /// A limit nobody has read is not a limit that is free.
  private var missing: String {
    guard let limits, limits.answer != .unpublished else { return "The limits are not reported" }
    if limits.answer == .noPlanLimit { return "No plan limit" }
    return Time.date(limits.observedAt).map { "Not read since \(Time.stamp($0))" } ?? "Not read yet"
  }
}
