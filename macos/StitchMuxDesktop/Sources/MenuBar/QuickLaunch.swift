import SwiftUI

/// The panel's page for a new session: as whom, and where. A click on a folder starts it.
struct QuickLaunch: View {
  private static let rows = 7
  let launcher: Launcher
  let start: (Launch) -> Void
  let back: () -> Void
  let more: () -> Void
  @ViewState private var query = ""
  @ViewState private var hovered: String?
  @FocusState private var typing: Bool
  @AppStorage("newSession.who") private var last = ""

  private var fleet: FleetStore { launcher.fleet }
  private var who: Who? {
    let people = launcher.people
    return people.first { $0.id == last } ?? people.first { $0.id == launcher.usual } ?? people.first
  }
  /// A typed path is a folder of its own, whether sessions know it or not.
  private var places: [Workplace] {
    let text = query.trimmed
    if text.hasPrefix("/") || text.hasPrefix("~") {
      let path = (text as NSString).expandingTildeInPath
      return [Workplace(machine: fleet.local, path: path, title: (path as NSString).lastPathComponent, isLocal: true)]
    }
    return Workplace.all(fleet.sessions).filter { $0.matches(text) }
  }

  var body: some View {
    let places = Array(places.prefix(Self.rows))
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 6) {
        Button(action: back) { Image(systemName: "chevron.left").font(.system(size: 12, weight: .semibold)).frame(width: 24, height: 24).contentShape(.rect) }
          .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("Back")
        Text("New Session").font(.system(size: 14, weight: .semibold))
        Spacer()
        Button("More Options…", action: more).buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(.secondary)
      }
      .padding(.leading, 10).padding(.trailing, 16)
      people.padding(.horizontal, 16)
      VStack(alignment: .leading, spacing: 1) {
        HStack(spacing: 6) {
          Image(systemName: "folder").foregroundStyle(.secondary)
          TextField("Project or a path", text: $query).textFieldStyle(.plain).focused($typing)
            .onSubmit { if let first = places.first { launch(first) } }
        }
        .font(.system(size: 13)).padding(.horizontal, 9).padding(.vertical, 7)
        .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 9, style: .continuous)).padding(.horizontal, 10).padding(.bottom, 6)
        ForEach(places) { place in row(place, isFirst: place.id == places.first?.id) }
        if places.isEmpty { Text("No session works in such a folder. Type its path.").font(.system(size: 12)).foregroundStyle(.secondary).padding(.horizontal, 16) }
      }
      .padding(.horizontal, 6)
    }
    .padding(.top, 12).padding(.bottom, 12)
    .onAppear { typing = true }
    .task { await launcher.load() }
  }

  private var people: some View {
    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 3), spacing: 6) {
      ForEach(launcher.people) { one in
        let isOn = one.id == who?.id
        Button { last = one.id } label: {
          VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
              AgentIcon(name: one.agent, size: 13)
              Text(one.title).font(.system(size: 12, weight: .medium)).lineLimit(1)
            }
            HStack(spacing: 5) {
              if one.isSignedOut { Text("signed out").foregroundStyle(.orange) }
              else if let used = one.used {
                Meter(percent: used, width: 40)
                Text("\(Int(used))%").monospacedDigit()
              } else { Text("limit unknown") }
            }
            .font(.system(size: 10)).foregroundStyle(.secondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading).padding(8).choice(isOn: isOn)
        }
        .buttonStyle(.plain).help([AgentIcon.title(one.agent), one.profile, one.account].compactMap { $0 }.joined(separator: " · "))
        .accessibilityAddTraits(isOn ? .isSelected : [])
      }
    }
  }

  private func row(_ place: Workplace, isFirst: Bool) -> some View {
    // The first is what Return starts, so it is lit until the pointer chooses another.
    let isLit = hovered == nil ? isFirst : hovered == place.id
    return Button { launch(place) } label: {
      HStack(spacing: 9) {
        ProjectIcon(project: place.project, face: place.face, size: 24)
        VStack(alignment: .leading, spacing: 1) {
          Text(place.title).font(.system(size: 13, weight: .medium)).lineLimit(1)
          Text((place.isLocal ? "" : "\(place.machine) · ") + shortPath(place.path)).font(.system(size: 11)).foregroundStyle(.secondary)
            .lineLimit(1).truncationMode(.middle)
        }
        Spacer(minLength: 6)
        if isLit, let draft = draft(place) {
          Text(draft.name).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).fixedSize()
          Image(systemName: isFirst && hovered == nil ? "return" : "plus").font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
        }
      }
      .padding(.horizontal, 10).padding(.vertical, 5).contentShape(.rect)
      .background(isLit ? AnyShapeStyle(.quaternary) : AnyShapeStyle(.clear), in: .rect(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain).onHover { hovered = $0 ? place.id : hovered == place.id ? nil : hovered }
  }

  private func draft(_ place: Workplace) -> Launch? {
    guard let who else { return nil }
    var launch = Launch(machine: place.machine, folder: place.path, agent: who.agent, mode: who.mode, profile: launcher.profile(of: who, on: place.machine))
    launch.name = launcher.name(launch)
    return launch
  }
  private func launch(_ place: Workplace) { draft(place).map(start) }
}
