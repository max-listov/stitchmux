import SwiftUI

/// What a session in a terminal is set to. Its choice is made in the picker of its own program, not in the owner of a runtime.
struct TerminalModel: Equatable { var model: String, effort: String? }

extension Conversation {
  var setsTerminalModel: Bool { capabilities?.terminalModel == true }
  var terminalModel: TerminalModel? {
    session.flatMap { session in session.modelName.map { .init(model: $0, effort: session.row.effort) } }
  }
}

/// The name of the model the next turns are answered by, and the choice of another one.
struct ModelMenu: View {
  let conversation: Conversation
  let actions: SessionActions
  var isShort = false
  @ViewState private var isOpen = false
  /// What a terminal session was just set to: its row says so a moment later.
  @ViewState private var asked: TerminalModel?

  private var canChange: Bool {
    guard conversation.setsTerminalModel else { return conversation.capabilities?.modelSelection == true && conversation.takesMessages }
    return conversation.session?.row.running == true
  }

  var body: some View {
    let live = (conversation.native?.selection ?? conversation.row?.selection)?.options
    let id = live?.model?.model ?? conversation.session?.row.modelId
    let effort = conversation.setsTerminalModel ? (asked ?? conversation.terminalModel)?.effort : live?.effort
    let label = HStack(spacing: 5) {
      AgentIcon(name: AgentIcon.maker(id) ?? conversation.session?.agent, size: 13)
      Text(asked?.model ?? conversation.session?.modelName ?? id ?? "Model").lineLimit(1).fixedSize()
      if !isShort, let effort { Text(effort).foregroundStyle(.tertiary) }
    }
    .font(.callout).foregroundStyle(.secondary)
    .onChange(of: conversation.terminalModel) { asked = nil }
    if canChange {
      Button { isOpen = true } label: { label.contentShape(.rect) }
        .buttonStyle(.plain).help("Change the model or effort")
        .popover(isPresented: $isOpen, arrowEdge: .top) { ModelChooser(conversation: conversation, actions: actions, asked: $asked) }
    } else { label }
  }
}

/// The model and effort of the next turns. Read when opened: a catalogue is a live answer.
struct ModelChooser: View {
  let conversation: Conversation
  let actions: SessionActions
  @Binding var asked: TerminalModel?
  @ViewState private var catalog: [CatalogModel]?
  @ViewState private var selection: Selection?
  @ViewState private var isChanging = false
  @ViewState private var failure: String?
  @ViewState private var height: CGFloat = 160

  private var inTerminal: Bool { conversation.setsTerminalModel }
  private var reported: TerminalModel? { conversation.terminalModel }
  /// Claude takes the choice between its turns only.
  private var waits: Bool { inTerminal && conversation.isWorking }

  var body: some View { content.task { await load() } }

  @ViewBuilder private var content: some View {
    if let failure { Text(failure).padding().frame(width: 280) } else if let catalog, inTerminal || selection != nil {
      VStack(spacing: 0) {
        if waits {
          Label("Can be changed after this turn", systemImage: "clock")
            .font(.callout).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding([.horizontal, .top], 12)
        }
        ScrollView {
          VStack(alignment: .leading, spacing: 2) { ForEach(catalog) { row($0) } }.padding(8)
            .onGeometryChange(for: CGFloat.self, of: \.size.height) { height = $0 }
        }
        // A popover keeps the height it opened with, which was that of the wait, unless the list says its own.
        .frame(height: min(height, 380))
        .disabled(isChanging || waits)
      }
      .overlay { if isChanging { ProgressView().controlSize(.small) } }
      .frame(width: 330)
    } else { ProgressView().controlSize(.small).padding(30) }
  }

  @ViewBuilder private func row(_ model: CatalogModel) -> some View {
    let provider = model.provider ?? selection?.options.model?.provider ?? ""
    let current = inTerminal ? (asked ?? reported)?.model == model.displayName : selection?.options.model?.model == model.id
    Button {
      if inTerminal { if !current { set(.init(model: model.displayName, effort: nil)) } } else { choose { $0.choose(.init(provider: provider, model: model.id)) } }
    } label: {
      HStack(spacing: 7) {
        AgentIcon(name: AgentIcon.maker(model.id) ?? AgentIcon.maker("\(provider)/x"), size: 14)
        VStack(alignment: .leading, spacing: 1) {
          Text(model.displayName)
          if !model.description.isEmpty { Text(model.description).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
        }
        Spacer()
        if current { Image(systemName: "checkmark").foregroundStyle(.tint) }
      }
      .padding(.horizontal, 8).padding(.vertical, 5).contentShape(.rect)
    }
    .buttonStyle(.plain)
    if current { options(model) }
  }

  @ViewBuilder private func options(_ model: CatalogModel) -> some View {
    if let efforts = model.supportedReasoningEfforts, !efforts.isEmpty {
      let effort = inTerminal ? (asked ?? reported)?.effort : selection?.options.effort
      Picker("Effort", selection: Binding(get: { effort ?? "" }, set: { value in
        if inTerminal { if !value.isEmpty { set(.init(model: model.displayName, effort: value)) } } else { choose { $0.effort = value.isEmpty ? nil : value } }
      })) {
        if !inTerminal || effort == nil { Text("Default").tag("") }
        ForEach(efforts, id: \.reasoningEffort) { Text($0.reasoningEffort.capitalized).tag($0.reasoningEffort) }
      }
      .controlSize(.small).padding(.horizontal, 28).padding(.bottom, 5)
    }
    if !inTerminal, let variants = model.variants, !variants.isEmpty {
      Picker("Variant", selection: Binding(get: { selection?.options.variant ?? "" }, set: { value in choose { $0.variant = value.isEmpty ? nil : value } })) {
        Text("Default").tag("")
        ForEach(variants, id: \.self) { Text($0).tag($0) }
      }
      .controlSize(.small).padding(.horizontal, 28).padding(.bottom, 5)
    }
  }

  private func load() async {
    failure = nil
    do {
      if inTerminal { return catalog = try await conversation.fleet.control.models(conversation.peer).filter { !$0.id.hasPrefix("default") } }
      guard let registration = conversation.registration else { return }
      async let models = conversation.fleet.control.models(conversation.peer)
      async let current = conversation.fleet.control.selection(conversation.peer, registration: registration)
      (catalog, selection) = try await (models, current)
    } catch { failure = Trouble.text(error) }
  }
  private func choose(_ change: (inout TurnOptions) -> Void) {
    guard let selection, let registration = conversation.registration else { return }
    var options = selection.options
    change(&options)
    actions.attempt("The model was not changed") {
      self.selection = try await conversation.fleet.control.select(
        conversation.peer, registration: registration, revision: selection.revision, options: options)
    }
  }
  private func set(_ choice: TerminalModel) {
    isChanging = true
    actions.attempt("The model was not changed") {
      defer { isChanging = false }
      try await conversation.fleet.control.setTerminalModel(conversation.peer, model: choice.model, effort: choice.effort)
      if choice != reported { asked = choice }
      conversation.fleet.refresh()
    }
  }
}
