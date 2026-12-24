import SwiftUI

/// A search through every stored conversation on every machine, finished and removed ones included.
struct SearchPage: View {
  let fleet: FleetStore
  let open: (_ session: String, _ line: Int) -> Void
  let showText: (_ title: String, _ text: String) -> Void
  @ViewState private var words = ""
  @ViewState private var query: API.SearchQuery?
  @ViewState private var role: API.Role?
  @ViewState private var period = 30
  @ViewState private var groups: [Found] = []
  @ViewState private var coverage: [API.SearchFrameEndMachine] = []
  @ViewState private var total: Int64?
  @ViewState private var truncated = false
  @ViewState private var running = false
  @ViewState private var failure: String?
  @FocusState private var focused: Bool

  private struct Found: Identifiable { let id: String; var matches: [API.SearchFrameMatchMatch] }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        TextField("Search every conversation", text: $words).textFieldStyle(.roundedBorder).focused($focused).onSubmit(start)
        Picker("Who said it", selection: $role) {
          Text("Anyone").tag(API.Role?.none)
          Text("You").tag(API.Role?.some(.user))
          Text("Agents").tag(API.Role?.some(.assistant))
        }
        .labelsHidden().fixedSize()
        Picker("When", selection: $period) {
          Text("Last Week").tag(7)
          Text("Last Month").tag(30)
          Text("Last Year").tag(365)
          Text("Any Time").tag(0)
        }
        .labelsHidden().fixedSize()
        Button("Search", action: start).disabled(words.isBlank)
      }
      .padding(.horizontal, 20).padding(.vertical, 12)
      .onChange(of: role) { if query != nil { start() } }
      .onChange(of: period) { if query != nil { start() } }
      Divider()
      List {
        ForEach(groups) { group in
          Section { ForEach(Array(group.matches.enumerated()), id: \.offset) { _, match in row(match) } } header: { header(group) }
        }
      }
      .listStyle(.plain)
      .overlay { state }
      if query != nil { footer }
    }
    .task(id: query) { await search() }
    .onAppear { focused = true }
  }

  private func start() {
    guard !words.isBlank else { return }
    var next = API.SearchQuery(pattern: words.trimmed, fixed: true, limit: 200)
    if let role { next.roles = [role] }
    if period > 0 { next.since = Time.iso(Calendar.current.startOfDay(for: .now.addingTimeInterval(-Double(period) * 86_400))) }
    query = next
  }

  private func search() async {
    guard let query else { return }
    (groups, coverage, total, truncated, failure, running) = ([], [], nil, false, nil, true)
    do {
      for try await frame in fleet.control.search(query) {
        switch frame {
        case .match(let found):
          let match = found.match
          if let index = groups.firstIndex(where: { $0.id == match.address }) { groups[index].matches.append(match) }
          else { groups.append(Found(id: match.address, matches: [match])) }
        case .end(let end): (coverage, total, truncated) = (end.machines, end.total, end.truncated)
        case .conversation, .mark, .unrecognized: break
        }
      }
    } catch { if !Task.isCancelled { failure = Trouble.text(error) } }
    if !Task.isCancelled { running = false }
  }

  /// The session that holds the conversation now, if there still is one.
  private func session(_ match: API.SearchFrameMatchMatch) -> Session? {
    fleet.sessions.first { $0.machine == match.machine && $0.row.uuid == match.threadId }
  }

  private func header(_ group: Found) -> some View {
    let match = group.matches[0]
    return HStack(spacing: 7) {
      AgentIcon(name: match.provider.rawValue, size: 14)
      Text(match.session ?? match.ofSession.map { "Subagent of \($0)" } ?? match.dir.map(shortPath) ?? match.threadId).fontWeight(.semibold).lineLimit(1)
      Text([match.machine, match.project].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(.secondary).lineLimit(1)
      Spacer()
      Text(group.matches.count.formatted()).monospacedDigit().foregroundStyle(.tertiary)
    }
    .font(.callout)
  }
  private func row(_ match: API.SearchFrameMatchMatch) -> some View {
    Button { show(match) } label: {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: match.role == .user ? "person.fill" : "sparkle").font(.caption2).foregroundStyle(match.role == .user ? Color(nsColor: Palette.accent) : .secondary).frame(width: 14)
        (Text(match.excerpt.before.flat).foregroundStyle(.secondary) + Text(match.excerpt.match.flat).bold() + Text(match.excerpt.after.flat).foregroundStyle(.secondary))
          .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
        if let date = Time.date(match.createdAt) { Text(Time.stamp(date)).font(.caption.monospacedDigit()).foregroundStyle(.tertiary) }
      }
      .padding(.vertical, 3).contentShape(.rect)
    }
    .buttonStyle(.plain)
  }
  private func show(_ match: API.SearchFrameMatchMatch) {
    if match.ofSession == nil, let session = session(match) { return open(session.id, Int(match.seq)) }
    // Without a session the conversation is read as text around the line.
    Task {
      do {
        let words = (query?.pattern ?? nil) ?? ""
        showText(match.dir.map(shortPath) ?? match.address,
                 try await Command.run(["transcript", match.address, "--grep", words, "-F", "--limit", "100"]))
      } catch { failure = Trouble.text(error) }
    }
  }

  @ViewBuilder private var state: some View {
    if let failure, groups.isEmpty { ContentUnavailableView("The search failed", systemImage: "exclamationmark.triangle", description: Text(failure)) }
    else if query == nil {
      ContentUnavailableView("Search every conversation", systemImage: "text.magnifyingglass",
                             description: Text("Every machine, finished and removed sessions included."))
    } else if groups.isEmpty { if running { ProgressView() } else { ContentUnavailableView.search(text: (query?.pattern ?? nil) ?? "") } }
  }
  private var footer: some View {
    let missing = coverage.compactMap { if case .unavailable(let machine) = $0 { machine } else { nil } }
    return HStack(spacing: 12) {
      if running { ProgressView().controlSize(.mini) }
      let shown = groups.reduce(0) { $0 + $1.matches.count }
      Text(truncated ? "First \(shown) of \(total.map { $0.formatted() } ?? "many") matches" : Amount.count(shown, "match", "matches"))
      if !missing.isEmpty {
        Label("Not searched: \(missing.map(\.machine).joined(separator: ", "))", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
          .help(missing.map { "\($0.machine): \($0.error)" }.joined(separator: "\n"))
      }
      Spacer()
    }
    .font(.callout).foregroundStyle(.secondary).padding(.horizontal, 20).frame(height: 32).background(.bar).overlay(alignment: .top) { Divider() }
  }
}

private extension String {
  /// An excerpt is one line whatever it was cut from.
  var flat: String { replacing(#/\s+/#, with: " ") }
}
