import AppKit
import SwiftUI

/// A new session, with everything about it to choose: which agent, on whose plan and what is left of
/// it, and where.
struct NewSessionSheet: View {
  let launcher: Launcher
  let close: () -> Void
  let created: (String) -> Void
  @ViewState private var name = ""
  @ViewState private var folder: String
  @ViewState private var machine: String
  @ViewState private var agent = "claude"
  @ViewState private var mode: String?
  @ViewState private var profile = "default"
  @ViewState private var busy = false
  @ViewState private var failure: String?
  @FocusState private var naming: Bool
  /// The same choice the panel remembers.
  @AppStorage("newSession.who") private var last = ""

  init(launcher: Launcher, workspace: String?, close: @escaping () -> Void, created: @escaping (String) -> Void) {
    self.launcher = launcher
    self.close = close
    self.created = created
    _folder = State(initialValue: workspace ?? NSHomeDirectory())
    _machine = State(initialValue: launcher.fleet.local)
  }

  private var fleet: FleetStore { launcher.fleet }
  private var isLocal: Bool { machine == fleet.local }
  private var ways: [API.Runtime] { launcher.runtimes.filter { $0.runtime.rawValue == agent } }
  private var people: [Who] { launcher.people(agent, on: machine) }
  private var place: Workplace? { Workplace.all(fleet.sessions).first { $0.machine == machine && $0.path == folder.trimmed } }
  private var launch: Launch { Launch(machine: machine, folder: folder.trimmed, agent: agent, mode: mode, profile: profile) }

  var body: some View {
    SheetFrame(title: "New Session", width: 580) {
      VStack(alignment: .leading, spacing: 16) {
        part("Agent") {
          LazyVGrid(columns: Self.columns(3), spacing: 8) { ForEach(agents, id: \.self) { tile($0) } }
          if ways.count > 1 {
            Picker("Runs", selection: $mode) {
              ForEach(ways) { Text($0.mode == .tui ? "In a terminal" : "Native").tag(String?.some($0.mode.rawValue)).disabled($0.availability != .configured) }
            }
            .pickerStyle(.segmented).labelsHidden().fixedSize().accessibilityLabel("How it runs")
          }
        }
        part("Profile") {
          LazyVGrid(columns: Self.columns(min(2, people.count)), spacing: 8) { ForEach(people) { card($0) } }
        }
        part("Folder") {
          HStack(spacing: 8) {
            if fleet.machines.count > 1 {
              Picker("Machine", selection: $machine) { ForEach(fleet.machines, id: \.machine) { Text($0.machine).tag($0.machine) } }
                .labelsHidden().fixedSize()
            }
            ProjectIcon(project: place?.project, face: place?.face, size: 20)
            TextField("Folder", text: $folder).labelsHidden()
            if isLocal { Button("Choose…", action: chooseFolder) }
          }
        }
        part("Name") { TextField("Name", text: $name, prompt: Text(launcher.name(launch))).labelsHidden().focused($naming) }
      }
      .textFieldStyle(.roundedBorder)
      if let failure { Text(failure).foregroundStyle(.red).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
    } buttons: {
      if busy { ProgressView().controlSize(.small) }
      Button("Cancel", role: .cancel, action: close).keyboardShortcut(.cancelAction)
      Button("Create", action: create).keyboardShortcut(.defaultAction).disabled(busy || folder.isBlank)
    }
    .onAppear { naming = true }
    .task {
      await launcher.load()
      let known = launcher.people
      guard let who = known.first(where: { $0.id == last }) ?? known.first(where: { $0.id == launcher.usual }) ?? known.first else { return }
      (agent, mode, profile) = (who.agent, who.mode, who.profile)
    }
    .onChange(of: machine) { if !people.contains(where: { $0.profile == profile }) { profile = launcher.stock(agent, on: machine) } }
  }

  /// Agents in the order the daemon lists them, those that cannot run here included: they say why.
  private var agents: [String] {
    var seen = Set<String>()
    return launcher.runtimes.map(\.runtime.rawValue).filter { seen.insert($0).inserted }
  }
  private static func columns(_ count: Int) -> [GridItem] { Array(repeating: GridItem(.flexible(), spacing: 8, alignment: .top), count: max(1, count)) }

  private func part(_ title: String, @ViewBuilder _ content: () -> some View) -> some View {
    VStack(alignment: .leading, spacing: 7) {
      Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
      content()
    }
  }

  private func tile(_ one: String) -> some View {
    let own = launcher.runtimes.filter { $0.runtime.rawValue == one }
    let isReady = own.contains { $0.availability == .configured }
    return Button {
      guard one != agent else { return }
      (agent, mode, profile) = (one, launcher.mode(one), launcher.stock(one, on: machine))
    } label: {
      HStack(spacing: 8) {
        AgentIcon(name: one, size: 18)
        Text(AgentIcon.title(one)).font(.system(size: 13, weight: .medium)).lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 10).padding(.vertical, 8).choice(isOn: one == agent)
    }
    .buttonStyle(.plain).disabled(!isReady).opacity(isReady ? 1 : 0.45)
    .help(isReady ? AgentIcon.title(one) : own.compactMap(\.reason).first ?? "Not set up on this Mac")
    .accessibilityAddTraits(one == agent ? .isSelected : [])
  }

  private func card(_ who: Who) -> some View {
    // The fullest three decide; their order stays the provider's.
    let fullest = Set(who.windows.sorted { $0.percent > $1.percent }.prefix(3).map(\.key))
    return Button { profile = who.profile } label: {
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 7) {
          AgentIcon(name: who.agent, size: 16)
          Text(who.title).font(.system(size: 13, weight: .medium)).lineLimit(1)
          Spacer(minLength: 4)
          if let account = who.account { Text(account).font(.system(size: 11)).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle) }
        }
        if who.isSignedOut {
          Label("Signed out, sign in first", systemImage: "exclamationmark.triangle.fill")
            .font(.system(size: 11)).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
        }
        LimitLines(limits: who.limits, windows: who.windows.filter { fullest.contains($0.key) })
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).padding(10).choice(isOn: who.profile == profile)
    }
    .buttonStyle(.plain).help([who.profile, who.account].compactMap { $0 }.joined(separator: " · "))
    .accessibilityAddTraits(who.profile == profile ? .isSelected : [])
  }

  private func chooseFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.directoryURL = URL(filePath: folder)
    if panel.runModal() == .OK, let url = panel.url { folder = url.path(percentEncoded: false) }
  }
  private func create() {
    busy = true
    failure = nil
    var launch = launch
    launch.name = name.isBlank ? launcher.name(launch) : name.trimmed
    Task {
      do {
        created(try await launcher.start(launch))
        if isLocal { last = "\(launch.agent)/\(launch.profile)" }
        close()
      } catch { failure = Trouble.text(error) }
      busy = false
    }
  }
}
