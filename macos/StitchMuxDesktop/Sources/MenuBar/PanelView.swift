import SwiftUI

/// Who waits, who works and how much is left, in one glance from the menu bar.
struct PanelView: View {
  static let width: CGFloat = 380
  private static let idleRows = 4
  let launcher: Launcher
  let state: PanelState
  let open: (Place?) -> Void
  /// The sheet with everything to choose, in the window.
  let chooseAll: () -> Void
  /// Closes the window; the way out for good is in the menu of the menu bar item.
  let quit: () -> Void
  private var fleet: FleetStore { launcher.fleet }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if state.isLaunching {
        QuickLaunch(launcher: launcher, start: start, back: { state.isLaunching = false }, more: chooseAll)
      } else {
        // Taller than the screen, it scrolls above the buttons.
        ViewThatFits(in: .vertical) {
          overview
          ScrollView { overview }
        }
        Divider().padding(.horizontal, 12)
        HStack(spacing: 2) {
          FooterButton(title: "New Session", symbol: "plus") { state.isLaunching = true }
          FooterButton(title: "Open", symbol: "macwindow") { open(nil) }
          FooterButton(title: "Quit", symbol: "power", action: quit)
            .disabled(!state.hasWindow)
            .help(state.hasWindow ? "Close the window and stay in the menu bar" : "Right-click the menu bar icon to quit completely")
        }
        .padding(8)
      }
    }
    .frame(width: Self.width)
    .modifier(PanelChrome())
  }

  private var overview: some View {
    VStack(alignment: .leading, spacing: 0) {
      limits
      if let problem = fleet.problem {
        Text(fleet.isUnreachable ? "StitchMux is not running. The app connects by itself when it starts." : problem)
          .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 16).padding(.bottom, 12)
      }
      launches
      waiting
      list("Working", SessionGroup.all(fleet.working, by: state.grouping), isFirst: true)
      list("Idle", SessionGroup.inOrder(Array(fleet.idle.prefix(Self.idleRows)), by: state.grouping), isFirst: fleet.working.isEmpty,
           hidden: fleet.idle.count - Self.idleRows)
      UpdateNotice(fleet: fleet).padding(.horizontal, 16).padding(.bottom, 12)
    }
    .padding(.top, 10).frame(maxWidth: .infinity, alignment: .leading)
  }

  /// Sessions being started, and why the last one was not.
  @ViewBuilder private var launches: some View {
    if !launcher.starting.isEmpty || launcher.failure != nil {
      VStack(alignment: .leading, spacing: 6) {
        ForEach(launcher.starting, id: \.name) { launch in
          HStack(spacing: 9) {
            AgentIcon(name: launch.agent, size: 17)
            Text("Starting \(launch.name)").font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 4)
            ActivityDots()
          }
        }
        if let failure = launcher.failure {
          HStack(alignment: .top, spacing: 8) {
            Text(failure).font(.system(size: 12)).foregroundStyle(.red).lineLimit(4).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Spacer(minLength: 0)
            Button { launcher.failure = nil } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .semibold)) }
              .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("Dismiss")
          }
        }
      }
      .padding(.horizontal, 16).padding(.bottom, 12)
    }
  }

  /// The session opens when it is ready, unless the person has gone on to something else.
  private func start(_ launch: Launch) {
    state.isLaunching = false
    Task {
      do {
        let address = try await launcher.start(launch)
        if state.isOpen { open(.session(address)) }
      } catch { launcher.failure = "\(launch.name) was not started. \(Trouble.text(error))" }
    }
  }
  private func startMore(in project: String) {
    Task {
      await launcher.load()
      if let launch = launcher.more(in: project) { start(launch) }
    }
  }

  @ViewBuilder private var waiting: some View {
    if !fleet.attention.isEmpty {
      VStack(alignment: .leading, spacing: 1) {
        PanelTitle("Waiting for You")
        ForEach(fleet.attention) { session in PanelQuestion(session: session) { open(.session(session.id)) } }
      }
      .padding(.horizontal, 6).padding(.bottom, 12)
    }
  }

  /// `hidden` sessions are only counted.
  @ViewBuilder private func list(_ title: String, _ groups: [SessionGroup], isFirst: Bool, hidden: Int = 0) -> some View {
    if !groups.isEmpty {
      VStack(alignment: .leading, spacing: 1) {
        HStack {
          PanelTitle(title)
          Spacer()
          if isFirst { GroupingMenu(state: state, hasMachines: fleet.machines.count > 1) }
        }
        ForEach(groups) { group in
          if state.grouping != .none {
            PanelHeader(group: group, add: group.isExtensible ? { startMore(in: group.title) } : nil)
          }
          ForEach(group.sessions) { session in
            PanelRow(session: session, isOpen: state.isOpen, grouping: state.grouping) { open(.session(session.id)) }
          }
        }
        if hidden > 0 {
          Button("\(hidden) more") { open(.sessions) }
            .buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.top, 2)
        }
      }
      .padding(.horizontal, 6).padding(.bottom, 12)
    }
  }

  /// How much is left on the accounts that sessions use now, the working ones first; of the rest only
  /// those that are about to run out.
  @ViewBuilder private var limits: some View {
    let standings = AccountStanding.all(fleet.accounts, sessions: fleet.sessions)
    if !standings.isEmpty {
      PanelLimits(standings: standings).padding(.horizontal, 10).padding(.bottom, 12)
    }
  }
}

private struct FooterButton: View {
  let title: String
  let symbol: String
  let action: () -> Void
  @ViewState private var hovering = false
  @Environment(\.isEnabled) private var isEnabled
  var body: some View {
    Button(action: action) {
      Label(title, systemImage: symbol).font(.system(size: 12, weight: .medium)).lineLimit(1).fixedSize()
        .frame(maxWidth: .infinity).padding(.vertical, 7).contentShape(.rect)
        .background(hovering && isEnabled ? AnyShapeStyle(.quaternary) : AnyShapeStyle(.clear), in: .rect(cornerRadius: 8, style: .continuous))
    }
    .buttonStyle(.plain).onHover { hovering = $0 }
  }
}

/// The panel window is clear, so the system popover material is drawn behind the content.
private struct PanelChrome: ViewModifier {
  @Environment(\.accessibilityReduceTransparency) private var opaque
  private static let radius: CGFloat = 20

  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: Self.radius, style: .continuous)
    content
      .background { if opaque { Color(nsColor: .windowBackgroundColor) } else { Material() } }
      .clipShape(shape)
      .overlay(shape.strokeBorder(.separator.opacity(0.6), lineWidth: 0.5).allowsHitTesting(false))
  }

  private struct Material: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
      let view = NSVisualEffectView()
      view.material = .popover
      view.state = .active
      view.blendingMode = .behindWindow
      view.wantsLayer = true
      view.layer?.cornerCurve = .continuous
      view.layer?.cornerRadius = PanelChrome.radius
      view.layer?.masksToBounds = true
      return view
    }
    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
  }
}
