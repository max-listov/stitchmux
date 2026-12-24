import SwiftUI

/// Every session with its numbers: to compare, to sort, and to act on many at once.
struct SessionsTable: View {
  let fleet: FleetStore
  @Bindable var navigation: Navigation
  let actions: SessionActions
  let go: (Place) -> Void
  @ViewState private var order = [KeyPathComparator(\Line.rank), KeyPathComparator(\Line.name)]

  /// The columns as values that can be compared.
  struct Line: Identifiable {
    let session: Session
    var id: String { session.id }
    var rank: Int { Presence.allCases.firstIndex(of: session.presence) ?? 0 }
    var name: String { session.name.lowercased() }
    var group: String { session.group }
    var profile: String { "\(session.agent) \(session.profileTitle)" }
    var model: String { session.modelName ?? "" }
    var context: Double { session.contextPercent ?? (session.contextWord == nil ? -1 : 0) }
    var memory: Int64 { session.live?.memoryBytes ?? -1 }
    var uptime: Double { session.row.uptime.seconds ?? -1 }
    var letters: Int64 { session.row.letters?.total ?? 0 }
    var machine: String { session.machine }
  }

  var body: some View {
    let lines = navigation.visible(fleet.sessions).map(Line.init).sorted(using: order)
    Table(lines, selection: $navigation.picked, sortOrder: $order) {
      TableColumn("Session", value: \.name) { line in
        HStack(spacing: 7) {
          AgentIcon(name: line.session.agent, size: 15)
          Text(line.session.name).fontWeight(.medium).lineLimit(1).layoutPriority(1)
          if line.session.row.pinned { Image(systemName: "pin.fill").font(.system(size: 9)).foregroundStyle(.tertiary) }
          if let role = line.session.row.role { Text("@\(role)").foregroundStyle(.secondary).lineLimit(1) }
        }
      }
      .width(min: 130, ideal: 185)
      TableColumn("State", value: \.rank) { line in
        HStack(spacing: 5) {
          if actions.busy[line.id] != nil { ProgressView().controlSize(.mini) } else { PresenceDot(presence: line.session.presence) }
          StateText(session: line.session)
            .foregroundStyle(line.session.presence.rank == 0 ? .primary : .secondary)
        }
        .help(line.session.question ?? line.session.trouble ?? line.session.stateText)
      }
      .width(min: 90, ideal: 150)
      TableColumn("Project", value: \.group) { line in
        HStack(spacing: 6) {
          ProjectIcon(line.session, size: 15)
          Text(line.group).lineLimit(1).truncationMode(.head).foregroundStyle(.secondary)
        }
      }
        .width(min: 80, ideal: 100)
      TableColumn("Profile", value: \.profile) { Text($0.session.profileTitle).lineLimit(1).foregroundStyle(.secondary).help($0.session.row.account?.label ?? "") }
        .width(min: 50, ideal: 62)
      TableColumn("Model", value: \.model) { line in
        HStack(spacing: 5) {
          if let maker = AgentIcon.maker(line.session.row.modelId ?? line.session.row.model) { AgentIcon(name: maker, size: 13) }
          Text(line.model).lineLimit(1).foregroundStyle(.secondary)
        }
      }
      .width(min: 70, ideal: 105)
      TableColumn("Context", value: \.context) { line in
        if let percent = line.session.contextPercent {
          HStack(spacing: 6) { Meter(percent: percent, width: 34); Text("\(Int(percent))%").monospacedDigit().foregroundStyle(.secondary) }
        } else if let word = line.session.contextWord { ContextWord(word: word) }
      }
      .width(min: 82, ideal: 86)
      // Beside an open conversation the list keeps what one chooses a session by.
      if !navigation.isPeeking {
        TableColumn("Memory", value: \.memory) { line in
          if line.memory > 0 { Text(Amount.bytes(line.memory)).monospacedDigit().foregroundStyle(.secondary) }
        }
        .width(min: 50, ideal: 62)
        TableColumn("Up", value: \.uptime) { line in
          if line.uptime >= 0 { Text(Time.span(line.uptime)).monospacedDigit().foregroundStyle(.secondary) }
        }
        .width(min: 40, ideal: 48)
        TableColumn("Letters", value: \.letters) { line in
          if line.letters > 0 { Text(line.letters.formatted()).monospacedDigit().foregroundStyle(.secondary) }
        }
        .width(min: 40, ideal: 44)
        TableColumn("Machine", value: \.machine) { Text($0.machine).lineLimit(1).foregroundStyle(.secondary) }
          .width(min: 45, ideal: 52)
      }
    }
    .contextMenu(forSelectionType: String.self) { ids in
      let chosen = ids.compactMap(fleet.session)
      if chosen.count == 1 { OpenItems(id: chosen[0].id, navigation: navigation) }
      SessionMenu(sessions: chosen, actions: actions)
    } primaryAction: { ids in
      if let id = ids.first { go(.session(id)) }
    }
    .onDeleteCommand { actions.run(.remove, on: chosen) }
    .overlay {
      if lines.isEmpty {
        if let problem = fleet.problem { ProblemView(problem: problem, isUnreachable: fleet.isUnreachable) }
        else if !fleet.loaded { ProgressView() }
        else if !navigation.filter.isBlank { ContentUnavailableView.search(text: navigation.filter) }
        else { ContentUnavailableView("No sessions yet", systemImage: "rectangle.stack", description: Text("Press ⌘N to start one.")) }
      }
    }
  }

  private var chosen: [Session] { navigation.picked.compactMap(fleet.session) }
}

struct ProblemView: View {
  let problem: String
  let isUnreachable: Bool
  var body: some View {
    ContentUnavailableView {
      Label(isUnreachable ? "StitchMux is not running" : "StitchMux did not answer", systemImage: "bolt.horizontal.circle")
    } description: {
      Text(isUnreachable ? "Install or start it with “stitchmux install”. The app connects by itself." : problem)
    } actions: {
      if isUnreachable, Command.path != nil {
        Button("Start StitchMux") { Task { try? await Command.run(["install"]) } }
      }
    }
  }
}
