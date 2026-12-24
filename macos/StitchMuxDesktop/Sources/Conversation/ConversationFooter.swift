import SwiftUI

/// Everything under the messages: what waits for an answer, why something is held, and the field.
struct ConversationFooter: View {
  @Bindable var conversation: Conversation
  let actions: SessionActions
  /// How tall what waits for an answer may grow: under it the composer must stay in sight.
  var room: CGFloat = .infinity
  @ViewState private var pendingHeight: CGFloat = 0
  @ViewState private var commands: [AgentCommand] = []
  @ViewState private var chosen = 0
  @ViewState private var suggestionsHeight: CGFloat = 0
  @ViewState private var dismissed = ""
  @ViewState private var waiting: [PendingMessage] = []

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ScrollView {
        PendingView(conversation: conversation).onGeometryChange(for: CGFloat.self, of: \.size.height) { pendingHeight = $0 }
      }
      .scrollBounceBehavior(.basedOnSize).frame(height: min(pendingHeight, room))
      if let notice {
        Label(notice.text, systemImage: notice.symbol).font(.callout).foregroundStyle(notice.color).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 12).padding(.vertical, 7).floating(radius: 12)
      }
      if let work = conversation.ongoing { OngoingStrip(work: work, room: room) }
      // A hold can outlive its message by a moment. Without a message nothing waits.
      if let hold, !waiting.isEmpty { WaitingMessages(fleet: conversation.fleet, hold: hold, pending: waiting).padding(.horizontal, 12).padding(.vertical, 7).floating(radius: 12) }
      if !suggestions.isEmpty { suggestionList }
      VStack(alignment: .leading, spacing: 6) {
        if !conversation.images.isEmpty { pictures }
        ComposerText(
          text: $conversation.draft, placeholder: placeholder, acceptsImages: acceptsImages,
          send: { conversation.send(now: $0) }, paste: { conversation.images += $0 }, suggest: suggest)
        controls
      }
      .padding(.horizontal, 12).padding(.top, 7).padding(.bottom, 8)
      .floating(radius: 16)
    }
    .frame(maxWidth: EntryLayout.maximumWidth)
    .padding(.horizontal, EntryLayout.margin).padding(.top, 8).padding(.bottom, 14)
    .frame(maxWidth: .infinity)
    .task(id: hold) { await readWaiting() }
    .task(id: conversation.hasCommands) { commands = (try? await conversation.commands()) ?? [] }
  }

  private var hold: API.Hold? { conversation.native?.hold ?? conversation.row?.deliveryHold }
  private func readWaiting() async {
    guard hold != nil else { return waiting = [] }
    while !Task.isCancelled {
      if let items = try? await conversation.fleet.control.pendingMessages(conversation.peer), items != waiting { waiting = items }
      try? await Task.sleep(for: .seconds(4))
    }
  }

  private var session: Session? { conversation.session }
  private var acceptsImages: Bool { conversation.capabilities?.imageInput == true && session?.isLocal == true }

  private var placeholder: String {
    guard let session else { return "The session is gone" }
    switch session.presence {
    case .sleeping: return "Message \(session.name) — this wakes it"
    case .stopped: return "Message \(session.name) — start it first"
    case .archived: return "\(session.name) is archived"
    case .working: return conversation.takesMessages && conversation.capabilities?.turnSteering == true
      ? "Message for after this turn, ⌘↩ to say it now" : "Message for after this turn"
    default: return "Message \(session.name)"
    }
  }

  private var notice: (text: String, symbol: String, color: Color)? {
    if let failure = conversation.sendFailure { return (failure, "exclamationmark.triangle", .red) }
    if let limit = conversation.row?.usageLimit {
      let until = Time.date(limit.resetsAt).map { " Until \(Time.stamp($0))." } ?? ""
      return ("\(limit.reason).\(until)", "hourglass", .orange)
    }
    if let session, session.presence == .blocked, let trouble = session.trouble { return (trouble, "exclamationmark.octagon", .red) }
    if conversation.loaded, let failure = conversation.failure, conversation.entries.isEmpty == false { return (failure, "exclamationmark.triangle", .orange) }
    return nil
  }

  /// In a narrow pane the words go first, then the numbers; the buttons stay.
  private var controls: some View {
    ViewThatFits(in: .horizontal) {
      controls(titles: true, numbers: true)
      controls(titles: false, numbers: true)
      controls(titles: false, numbers: false)
    }
    .frame(height: 22)
  }
  private func controls(titles: Bool, numbers: Bool) -> some View {
    HStack(spacing: 10) {
      ModelMenu(conversation: conversation, actions: actions, isShort: !titles)
      PermissionMenu(conversation: conversation, actions: actions, isShort: !titles)
      Spacer(minLength: 4)
      if numbers, let percent = conversation.native?.context?.percent ?? session?.contextPercent {
        HStack(spacing: 5) {
          Meter(percent: percent, width: 36)
          Text("\(Int(percent))%").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        }
        .help("Context used")
      } else if numbers, let word = session?.contextWord { ContextWord(word: word).font(.caption) }
      if conversation.canInterrupt {
        Button { actions.attempt("The turn was not stopped") { try await conversation.interrupt() } } label: {
          Image(systemName: "stop.circle.fill").font(.system(size: 21))
        }
        .buttonStyle(.plain).foregroundStyle(.secondary).help("Stop the turn").accessibilityLabel("Stop the turn")
      }
      Button { conversation.send() } label: {
        if conversation.sending { ProgressView().controlSize(.small).frame(width: 21, height: 21) } else {
          Image(systemName: "arrow.up.circle.fill").font(.system(size: 21))
        }
      }
      .buttonStyle(.plain).foregroundStyle(conversation.canSend ? Color(nsColor: Palette.accent) : Color.secondary.opacity(0.5))
      .disabled(!conversation.canSend).help("Send").accessibilityLabel("Send")
    }
  }

  private var pictures: some View {
    HStack(spacing: 8) {
      ForEach(conversation.images) { picture in
        if let image = NSImage(data: picture.data) {
          Image(nsImage: image).resizable().scaledToFill().frame(width: 54, height: 54).clipShape(.rect(cornerRadius: 7))
            .overlay(alignment: .topTrailing) {
              Button { conversation.images.removeAll { $0.id == picture.id } } label: {
                Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.65))
              }
              .buttonStyle(.plain).padding(2).accessibilityLabel("Remove image")
            }
        }
      }
    }
  }

  // MARK: Slash commands

  private var suggestions: [AgentCommand] {
    let draft = conversation.draft
    guard draft.hasPrefix("/"), !draft.contains(where: \.isWhitespace), draft != dismissed else { return [] }
    let typed = draft.dropFirst().lowercased()
    return Array(commands.filter { typed.isEmpty || $0.name.lowercased().contains(typed) }
      .sorted { $0.name.lowercased().hasPrefix(typed) && !$1.name.lowercased().hasPrefix(typed) })
  }
  private var suggestionList: some View {
    ScrollViewReader { list in
      ScrollView {
        suggestionRows.onGeometryChange(for: CGFloat.self, of: \.size.height) { suggestionsHeight = $0 }
      }
      .scrollBounceBehavior(.basedOnSize).frame(height: min(suggestionsHeight, 232, room))
      .onChange(of: chosen) { list.scrollTo(suggestions[min(chosen, suggestions.count - 1)].id) }
    }
    .padding(5).floating(radius: 12)
  }
  private var suggestionRows: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(suggestions.enumerated()), id: \.element.id) { index, command in
        Button { take(command) } label: {
          HStack(spacing: 8) {
            Text("/\(command.name)").fontWeight(.medium)
            Text(command.argumentHint).foregroundStyle(.tertiary)
            Text(command.description).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
          }
          .font(.callout).padding(.horizontal, 10).padding(.vertical, 5)
          .background(index == min(chosen, suggestions.count - 1) ? Color.accentColor.opacity(0.15) : .clear, in: .rect(cornerRadius: 6))
          .contentShape(.rect)
        }
        .buttonStyle(.plain)
      }
    }
  }
  private func take(_ command: AgentCommand) {
    conversation.draft = "/\(command.name) "
    chosen = 0
  }
  private func suggest(_ step: ComposerText.Suggestion) -> Bool {
    let list = suggestions
    guard !list.isEmpty else { return false }
    switch step {
    case .up: chosen = max(0, min(chosen, list.count - 1) - 1)
    case .down: chosen = min(list.count - 1, chosen + 1)
    case .dismiss: dismissed = conversation.draft
    case .accept:
      let command = list[min(chosen, list.count - 1)]
      // The whole name is there already: the key sends it.
      if conversation.draft == "/\(command.name)" { return false }
      take(command)
    }
    return true
  }
}

struct PermissionMenu: View {
  let conversation: Conversation
  let actions: SessionActions
  var isShort = false
  @ViewState private var supported: [API.Mode] = []
  @ViewState private var shown: API.Mode?

  var body: some View {
    let mode = conversation.native?.permissionMode ?? shown
    if conversation.capabilities?.permissionModes == true, let mode {
      Menu {
        ForEach(supported.isEmpty ? [mode] : supported, id: \.self) { option in
          Button { set(option, from: mode) } label: {
            if option == mode { Label(Self.title(option), systemImage: "checkmark") } else { Text(Self.title(option)) }
          }
        }
      } label: {
        let symbol = mode == .bypassPermissions ? "lock.open" : "lock.shield"
        if isShort { Image(systemName: symbol).accessibilityLabel(Self.title(mode)) } else { Label(Self.title(mode), systemImage: symbol) }
      }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().font(.callout)
        .foregroundStyle(mode == .bypassPermissions ? Color.orange : .secondary)
        .help("What the agent may do without asking")
        .task(id: conversation.registration) { await load() }
    } else if conversation.capabilities?.permissionModes == true {
      Color.clear.frame(width: 0, height: 0).task(id: conversation.registration) { await load() }
    }
  }

  static func title(_ mode: API.Mode) -> String {
    switch mode {
    case .default: "Ask First"
    case .plan: "Plan Only"
    case .acceptEdits: "Accept Edits"
    case .bypassPermissions: "Never Ask"
    case .unrecognized(let name): name
    }
  }
  private func load() async {
    guard let registration = conversation.registration,
          let answer = try? await conversation.fleet.control.permission(conversation.peer, registration: registration) else { return }
    supported = answer.supported
    shown = answer.native?.mode
  }
  private func set(_ mode: API.Mode, from current: API.Mode) {
    guard mode != current, let registration = conversation.registration else { return }
    actions.attempt("The permission mode was not changed") {
      let answer = try await conversation.fleet.control.setPermission(conversation.peer, registration: registration, from: current, to: mode)
      shown = answer.native?.mode
    }
  }
}
