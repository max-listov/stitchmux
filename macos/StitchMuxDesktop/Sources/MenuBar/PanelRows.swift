import SwiftUI

struct PanelTitle: View {
  let title: String
  init(_ title: String) { self.title = title }
  var body: some View {
    Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.bottom, 2)
      .accessibilityAddTraits(.isHeader)
  }
}

/// By what the sessions of the panel are grouped.
struct GroupingMenu: View {
  @Bindable var state: PanelState
  let hasMachines: Bool
  var body: some View {
    Menu {
      Picker("Group By", selection: $state.grouping) {
        // The lists of the panel are the states already.
        ForEach(Grouping.allCases.filter { $0 != .state && (hasMachines || $0 != .machine) }, id: \.self) { Text($0.title).tag($0) }
      }
      .pickerStyle(.inline)
    } label: {
      HStack(spacing: 3) {
        Text(state.grouping.title)
        Image(systemName: "chevron.up.chevron.down").font(.system(size: 8, weight: .semibold))
      }
      .font(.system(size: 11)).foregroundStyle(.secondary).padding(.horizontal, 6).padding(.vertical, 2).contentShape(.rect)
    }
    .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize().padding(.trailing, 4)
    .help("Group sessions by").accessibilityLabel("Group by \(state.grouping.title)")
  }
}

/// The name of a group. A project gets one more session from the button that appears under the pointer.
struct PanelHeader: View {
  let group: SessionGroup
  let add: (() -> Void)?
  @ViewState private var hovering = false
  var body: some View {
    HStack(spacing: 8) {
      if group.isPlace { ProjectIcon(project: group.project, face: group.face) } else if let agent = group.agent { AgentIcon(name: agent, size: 14) }
      Text(group.title).font(.system(size: 12, weight: .semibold)).lineLimit(1).truncationMode(.middle)
      Spacer(minLength: 4)
    }
    .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
    .padding(.leading, 10).padding(.top, 6).padding(.bottom, 1).contentShape(.rect)
    .overlay(alignment: .bottomTrailing) {
      if let add, hovering { AddButton(project: group.title, action: add).padding(.trailing, 7) }
    }
    .onHover { hovering = $0 }
    .accessibilityAction(named: "New Session") { add?() }
  }
}

/// One more session of a project, as the last one there.
struct AddButton: View {
  let project: String
  let action: () -> Void
  var body: some View {
    Button(action: action) {
      Image(systemName: "plus").font(.system(size: 10, weight: .bold)).frame(width: 20, height: 20).background(.quaternary, in: .circle).contentShape(.circle)
    }
    .buttonStyle(.plain).help("New session in \(project)").accessibilityLabel("New session in \(project)")
  }
}

/// A session that works or stands idle: one line, for its group says the rest, and one more for what it waits for.
struct PanelRow: View {
  let session: Session
  let isOpen: Bool
  let grouping: Grouping
  let open: () -> Void
  var body: some View {
    PanelButton(action: open) {
      HStack(spacing: 8) {
        // What the heading does not tell.
        if grouping == .project { AgentIcon(name: session.agent, size: 13) } else { ProjectIcon(session, size: 14) }
        VStack(alignment: .leading, spacing: 0) {
          Text(session.name).font(.system(size: 13)).lineLimit(1).truncationMode(.middle)
          // What it waits for, in words too long for the line of its name.
          if session.brief != nil { StateText(session: session).font(.system(size: 11)).foregroundStyle(.secondary) }
        }
        .layoutPriority(1)
        // A whole name or none: the first letter of a model says nothing.
        if session.brief == nil, let model = session.modelName {
          ViewThatFits(in: .horizontal) { Text(model).font(.system(size: 11)).foregroundStyle(.tertiary).lineLimit(1).fixedSize(); Color.clear.frame(width: 0, height: 0) }
        }
        Spacer(minLength: 2)
        ContextFill(session: session)
        clock
        PresenceDot(presence: session.presence, size: 7).frame(width: 14)
      }
      .padding(.leading, grouping == .none ? 10 : 36).padding(.trailing, 10).frame(height: session.brief == nil ? 24 : 38)
    }
  }

  /// How long it works, to the second, or how long it has been quiet. A closed panel must not tick.
  @ViewBuilder private var clock: some View {
    let works = session.presence.isBusy
    if let since = session.presence == .background ? session.ongoing?.since : works ? session.turnStarted : session.presence == .idle ? session.quietSince : nil {
      TimelineView(.periodic(from: .now, by: isOpen ? (works ? 1 : 30) : 86_400)) { context in
        let seconds = context.date.timeIntervalSince(since)
        Text(works ? Time.running(seconds) : Time.span(seconds)).font(.system(size: 11)).monospacedDigit().fixedSize().foregroundStyle(.tertiary)
      }
    }
  }
}

/// Why a session has no number for its context.
struct ContextWord: View {
  let word: String
  var body: some View {
    Text(word).foregroundStyle(.secondary).fixedSize().help(Session.contextHelp[word] ?? "").accessibilityLabel("Context: \(word)")
  }
}

/// How much of its context a session has filled: a small ring, and the tokens out of how many.
private struct ContextFill: View {
  let session: Session
  var body: some View {
    if let percent = session.contextPercent, let fill = session.contextFill {
      HStack(spacing: 4) {
        ZStack {
          Circle().stroke(.quaternary, lineWidth: 2)
          Circle().trim(from: 0, to: min(1, max(0.03, percent / 100)))
            .stroke(Meter.color(percent), style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
        }
        .frame(width: 9, height: 9)
        Text(fill).font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary).fixedSize()
      }
      .help("Context: \(Int(percent))% used")
      .accessibilityElement(children: .ignore).accessibilityLabel("Context \(Int(percent)) percent used")
    } else if let word = session.contextWord { ContextWord(word: word).font(.system(size: 11)) }
  }
}

/// A session that waits for a person, with what it asks.
struct PanelQuestion: View {
  let session: Session
  let open: () -> Void
  var body: some View {
    PanelButton(action: open) {
      HStack(spacing: 9) {
        SessionFace(session: session, size: 24).padding(.trailing, 3)
        VStack(alignment: .leading, spacing: 1) {
          Text(session.name).font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
          Text(session.question ?? (session.presence == .blocked ? session.trouble : nil) ?? about)
            .font(.system(size: 11)).foregroundStyle(session.presence.color).lineLimit(1)
        }
        Spacer(minLength: 4)
        PresenceDot(presence: session.presence, size: 7).frame(width: 14)
      }
      .padding(.horizontal, 10).padding(.vertical, 5)
    }
  }
  private var about: String { [session.group, session.modelName].compactMap { $0 }.joined(separator: " · ") }
}

/// A row of the panel that lights up under the pointer.
private struct PanelButton<Content: View>: View {
  let action: () -> Void
  @ViewBuilder let content: () -> Content
  @ViewState private var hovering = false
  var body: some View {
    Button(action: action) { content().contentShape(.rect) }
      .buttonStyle(.plain)
      .background(hovering ? AnyShapeStyle(.quaternary) : AnyShapeStyle(.clear), in: .rect(cornerRadius: 9, style: .continuous))
      .onHover { hovering = $0 }
  }
}
