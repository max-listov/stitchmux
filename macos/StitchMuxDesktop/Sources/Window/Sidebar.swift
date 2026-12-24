import SwiftUI

/// Pages on top, every session below, grouped by one question at a time.
struct Sidebar: View {
  let fleet: FleetStore
  @Bindable var navigation: Navigation
  let actions: SessionActions

  var body: some View {
    let groups = SessionGroup.all(navigation.visible(fleet.sessions), by: navigation.grouping)
    List(selection: $navigation.selection) {
      Section {
        ForEach(Place.pages, id: \.self) { place in
          Label(place.title, systemImage: place.symbol).tag(place)
            .badge(place == .sessions ? fleet.attention.count : 0)
        }
      }
      ForEach(groups) { group in
        Section(isExpanded: $navigation[isExpanded: group.id]) {
          ForEach(group.sessions) { session in
            SessionLine(session: session, busy: actions.busy[session.id], showsMachine: navigation.grouping != .machine,
                        isShown: isBoard && navigation.board.contains(session.id))
              .tag(Place.session(session.id))
              .itemProvider { PaneDrag.provider(session.id) }
          }
        } header: { SidebarHeader(group: group, actions: actions) }
      }
    }
    .listStyle(.sidebar)
    .contextMenu(forSelectionType: Place.self) { places in
      let chosen = places.compactMap { place -> Session? in if case .session(let id) = place { fleet.session(id) } else { nil } }
      if chosen.count == 1 { OpenItems(id: chosen[0].id, navigation: navigation) }
      if !chosen.isEmpty { SessionMenu(sessions: chosen, actions: actions) }
    }
    .overlay { if fleet.sessions.isEmpty { empty } }
    .safeAreaInset(edge: .top, spacing: 0) { tools }
    .safeAreaInset(edge: .bottom, spacing: 0) { UpdateNotice(fleet: fleet).padding(10) }
  }

  private var isBoard: Bool { navigation.board.panes.count > 1 }

  private var tools: some View {
    HStack(spacing: 6) {
      HStack(spacing: 5) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("Filter sessions", text: $navigation.filter).textFieldStyle(.plain)
        if !navigation.filter.isEmpty {
          Button { navigation.filter = "" } label: { Image(systemName: "xmark.circle.fill") }
            .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("Clear filter")
        }
      }
      .searchField()
      Menu {
        Picker("Group By", selection: $navigation.grouping) {
          ForEach(Grouping.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        .pickerStyle(.inline)
        if fleet.machines.count > 1 {
          Picker("Machine", selection: $navigation.machine) {
            Text("All Machines").tag(String?.none)
            ForEach(fleet.machines, id: \.machine) { Text($0.machine).tag(String?.some($0.machine)) }
          }
          .pickerStyle(.inline)
        }
        Toggle("Show Archived", isOn: $navigation.showsArchived)
      } label: { Image(systemName: navigation.machine == nil ? "square.stack.3d.up" : "square.stack.3d.up.fill") }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("Group and narrow the list")
        .accessibilityLabel("Group and narrow the list")
    }
    .padding(.horizontal, 10).padding(.vertical, 6)
  }

  @ViewBuilder private var empty: some View {
    if let problem = fleet.problem {
      Text(problem).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center).padding()
    } else if !fleet.loaded { ProgressView().controlSize(.small) }
  }
}

/// The name of a group with its numbers, which give their place to a button for one more session.
private struct SidebarHeader: View {
  let group: SessionGroup
  let actions: SessionActions
  @ViewState private var hovering = false
  var body: some View {
    HStack(spacing: 5) {
      if let agent = group.agent { AgentIcon(name: agent, size: 12) }
      if group.isPlace { ProjectIcon(project: group.project, face: group.face, size: 15) }
      Text(group.title).lineLimit(1).truncationMode(.head)
      Spacer(minLength: 4)
      if isStarting { ProgressView().controlSize(.mini) } else if hovering, group.isExtensible {
        AddButton(project: group.title) { actions.startMore(in: group.title) }.padding(.vertical, -4)
      } else {
        let urgent = group.sessions.filter { $0.presence == .asks || $0.presence == .blocked }.count
        if urgent > 0 { Text("\(urgent)").foregroundStyle(.orange) }
        Text("\(group.sessions.count)").foregroundStyle(.tertiary)
      }
    }
    .font(.caption.weight(.semibold).monospacedDigit())
    .padding(.trailing, 13).contentShape(.rect).onHover { hovering = $0 }
  }
  private var isStarting: Bool {
    actions.launcher.starting.contains { launch in group.sessions.contains { $0.machine == launch.machine && $0.row.dir == launch.folder } }
  }
}

struct SessionLine: View {
  let session: Session
  let busy: SessionAction?
  let showsMachine: Bool
  /// It is one of several on screen.
  let isShown: Bool

  var body: some View {
    HStack(spacing: 6) {
      AgentIcon(name: session.agent, size: 14).opacity(session.presence.rank == 0 ? 1 : 0.5)
      Text(session.name).lineLimit(1).truncationMode(.middle)
        .foregroundStyle(session.presence.rank == 0 ? .primary : .secondary)
      if session.row.pinned { Image(systemName: "pin.fill").font(.system(size: 8)).foregroundStyle(.tertiary).accessibilityLabel("Pinned") }
      if isShown { Image(systemName: "rectangle.split.2x1").font(.system(size: 9)).foregroundStyle(.tertiary).accessibilityLabel("On screen") }
      Spacer(minLength: 2)
      if showsMachine, !session.isLocal { Text(session.machine).font(.caption2).foregroundStyle(.tertiary).lineLimit(1) }
      if busy != nil { ProgressView().controlSize(.mini) } else { PresenceDot(presence: session.presence, size: 7) }
    }
    .help(help)
  }
  private var help: String {
    [session.id, session.presence.title, session.question ?? session.brief?.text, session.presence == .blocked ? session.trouble : nil, session.row.dir.map(shortPath)]
      .compactMap { $0 }.joined(separator: "\n")
  }
}
