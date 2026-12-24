import SwiftUI

/// Everything known about the open session, and what can be changed about it.
struct Inspector: View {
  let fleet: FleetStore
  let id: String
  let conversation: Conversation?
  let actions: SessionActions
  let open: (API.MessageSubagent) -> Void
  @ViewState private var pending: [PendingMessage] = []
  @ViewState private var servers: [ToolServer]?
  @ViewState private var serversFailure: String?

  var body: some View {
    if let session = fleet.session(id) {
      Form {
        head(session)
        if let native = conversation?.native { work(native) }
        if !pending.isEmpty { waiting }
        about(session)
        if let limits = session.row.planLimits, !limits.windows.isEmpty { LimitsSection(limits: limits, plan: session.row.account?.subscription ?? limits.plan) }
        if session.row.running, conversation?.capabilities?.mcpControl == true { tools }
      }
      .formStyle(.grouped)
      .task(id: conversation?.turn) { await loadPending() }
      .task(id: session.presence) { await loadPending() }
    }
  }

  // MARK: State

  private func head(_ session: Session) -> some View {
    Section {
      HStack(spacing: 10) {
        SessionFace(session: session, size: 32).padding(.trailing, 4)
        VStack(alignment: .leading, spacing: 2) {
          Text(session.name).font(.headline).lineLimit(1).truncationMode(.middle)
          HStack(spacing: 4) {
            PresenceDot(presence: session.presence, size: 7)
            StateText(session: session).foregroundStyle(.secondary)
          }
          .font(.callout)
        }
        Spacer(minLength: 0)
        if actions.busy[session.id] != nil { ProgressView().controlSize(.small) }
      }
      if let trouble = session.trouble { Text(trouble).font(.callout).foregroundStyle(.red).textSelection(.enabled) }
      if !session.row.stale.isEmpty {
        Label("Restart it to apply: \(session.row.stale.joined(separator: ", "))", systemImage: "arrow.clockwise")
          .font(.callout).foregroundStyle(.orange)
      }
      HStack {
        ForEach([SessionAction.wake, .start, .sleep, .restart, .stop].filter { $0.applies(to: session) }) { action in
          Button { actions.run(action, on: [session]) } label: { Image(systemName: action.symbol).frame(width: 18, height: 16) }
            .help(action.title).accessibilityLabel(action.title)
        }
        Spacer()
        Menu { SessionMenu(sessions: [session], actions: actions) } label: { Image(systemName: "ellipsis") }
          .menuIndicator(.hidden).fixedSize().accessibilityLabel("More actions")
      }
      .disabled(actions.busy[session.id] != nil)
    }
  }

  @ViewBuilder private func work(_ native: Conversation.Native) -> some View {
    if let plan = native.plan, !plan.steps.isEmpty {
      Section("Plan · \(plan.steps.filter { $0.status == .completed }.count) of \(plan.steps.count)") {
        ForEach(Array(plan.steps.enumerated()), id: \.offset) { _, step in PlanStep(step: step) }
      }
    }
    if !native.subagents.isEmpty {
      Section("Subagents") {
        ForEach(native.subagents, id: \.conversationId) { agent in
          Button {
            open(.init(
              id: agent.conversationId, type: agent.typeName, description: agent.role, model: nil,
              state: agent.state == .working ? .running : .finished, startedAt: nil, finishedAt: nil, toolCalls: nil, usage: nil,
              available: true))
          } label: {
            SubagentRow(agent: agent)
          }
          .buttonStyle(.plain).font(.callout)
        }
      }
    }
    if !native.tasks.isEmpty {
      Section("Background Tasks") {
        ForEach(native.tasks, id: \.callId) { task in
          HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 2) {
              Text(task.command).font(.system(size: 11, design: .monospaced)).lineLimit(3).textSelection(.enabled)
              Text([task.state.rawValue, Time.date(task.startedAt).map { "since \(Time.stamp($0))" }].compactMap { $0 }.joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if task.state == .running, let conversation {
              Button { actions.attempt("The task was not stopped") { try await fleet.control.stopBackground(conversation.peer, call: task.callId) } }
                label: { Image(systemName: "stop.circle") }
                .buttonStyle(.plain).help("Stop this task").accessibilityLabel("Stop this task")
            }
          }
        }
      }
    }
    if !native.waits.isEmpty {
      Section("Scheduled") {
        ForEach(native.waits, id: \.callId) { wait in
          LabeledContent(wait.prompt ?? "Continues by itself", value: Time.date(wait.expectedAt).map { Time.stamp($0) } ?? wait.state.rawValue).font(.callout)
        }
      }
    }
  }

  private var waiting: some View {
    Section("Waiting Messages") {
      ForEach(pending) { item in
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 2) {
            Text(Framing.shortSender(item.from)).font(.caption).foregroundStyle(.secondary)
            Text(item.body).font(.callout).lineLimit(4)
          }
          Spacer()
          if item.hurryable == true, let session = fleet.session(id), let target = session.peer {
            Button("Send Now") {
              actions.attempt("The message was not sent now") {
                let outcome = try await fleet.control.sendMessageNow(target, item.messageId)
                await loadPending()
                if outcome != .now, outcome != .next { throw Command.Failure(text: "It is \(outcome.rawValue).") }
              }
            }
            .controlSize(.small)
            .help("The agent reads it now, in the middle of its work, instead of at the end")
          }
          if item.cancellable, fleet.session(id)?.isLocal == true {
            Button {
              actions.attempt("The message was not taken back") {
                let outcome = try await fleet.control.cancelMessage(item.messageId)
                await loadPending()
                if outcome != .cancelled { throw Command.Failure(text: "It is \(outcome.rawValue).") }
              }
            } label: { Image(systemName: "xmark.circle") }
              .buttonStyle(.plain).foregroundStyle(.secondary).help("Take it back").accessibilityLabel("Take the message back")
          }
        }
      }
    }
  }

  // MARK: Facts

  private func about(_ session: Session) -> some View {
    let row = session.row
    return Section("About") {
      Fact("Agent", "\(AgentIcon.title(session.agent)) · \(session.profileTitle)", help: "Profile \(session.profile)")
      if let account = row.account?.label { Fact("Account", account) }
      Fact("Address", session.id)
      if let role = row.role { Fact("Role", "@\(role)") }
      if let project = session.project { Fact("Project", project) }
      if let dir = row.dir { Fact("Folder", shortPath(dir), help: dir) }
      if let model = session.modelName { Fact("Model", model, help: row.modelId) }
      if let used = row.context.usedTokens {
        Fact("Context", [Amount.short(used), row.context.limitTokens.map(Amount.short)].compactMap { $0 }.joined(separator: " of "))
      }
      if let seconds = row.uptime.seconds, row.running { Fact("Running for", Time.span(seconds)) }
      if let memory = session.live?.memoryBytes, memory > 0 { Fact("Memory", Amount.bytes(memory)) }
      if let cost = row.costUsd { Fact("Cost", Amount.dollars(cost)) }
      if let letters = row.letters, letters.total > 0 {
        Fact("Letters", [letters.total.formatted(), Time.date(letters.lastAt).map { "last \(Time.stamp($0))" }].compactMap { $0 }.joined(separator: ", "))
      }
      if let file = row.envFile { Fact("Environment", shortPath(file.path) + (file.present ? "" : " — missing"), help: file.path) }
      if let created = Time.date(row.createdAt) { Fact("Created", Time.stamp(created)) }
      if let thread = row.uuid { Fact("Conversation", thread) }
    }
  }

  // MARK: Tool servers

  private var tools: some View {
    Section("Tool Servers") {
      if let serversFailure { Text(serversFailure).font(.callout).foregroundStyle(.red) }
      if let servers {
        if servers.isEmpty { Text("None").foregroundStyle(.secondary) }
        ForEach(servers) { server in
          HStack {
            VStack(alignment: .leading, spacing: 1) {
              Text(server.name)
              Text([server.status.rawValue, server.tools.map { Amount.count($0, "tool") }, server.error].compactMap { $0 }.joined(separator: " · "))
                .font(.caption).foregroundStyle(server.status == .failed ? .red : .secondary).lineLimit(3)
            }
            Spacer()
            Menu {
              Button("Reconnect") { control(server, .reconnect) }
              if server.status == .disabled { Button("Enable") { control(server, .enable) } } else { Button("Disable") { control(server, .disable) } }
            } label: { Image(systemName: "ellipsis") }
              .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("Actions for \(server.name)")
          }
        }
      } else { Button("Show Tool Servers") { Task { await loadServers() } } }
    }
  }
  private func control(_ server: ToolServer, _ action: API.ControlMcpControlInputAction) {
    guard let conversation else { return }
    actions.attempt("“\(server.name)” did not change") {
      try await fleet.control.toolServer(conversation.peer, server.name, action: action)
      await loadServers()
    }
  }
  private func loadServers() async {
    guard let conversation else { return }
    do {
      servers = try await fleet.control.toolServers(conversation.peer)
      serversFailure = nil
    } catch { serversFailure = Trouble.text(error) }
  }
  private func loadPending() async {
    guard let conversation else { return }
    if let items = try? await fleet.control.pendingMessages(conversation.peer), items != pending { pending = items }
  }
}

private struct SubagentRow: View {
  let agent: API.NativeSubagent
  var body: some View {
    let name: String? = agent.agentName ?? agent.role ?? agent.typeName
    VStack(alignment: .leading, spacing: 2) {
      HStack {
        Text(name ?? "Subagent").lineLimit(1)
        Spacer()
        Text(agent.state.rawValue).foregroundStyle(agent.state == .working ? .blue : .secondary)
      }
      if let step { Text(step).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
    }
    .contentShape(.rect)
  }
  private var step: String? {
    guard let step = agent.activeStep else { return nil }
    return step.summary ?? step.toolName ?? step.kind.rawValue
  }
}

private struct PlanStep: View {
  let step: API.NativeSnapshotPlanStep
  var body: some View {
    let isDone = step.status == .completed
    Label { Text(step.title).strikethrough(isDone).foregroundStyle(isDone ? .secondary : .primary) } icon: {
      switch step.status {
      case .completed: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
      case .inProgress: Image(systemName: "circle.dotted.circle").foregroundStyle(.blue)
      case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
      default: Image(systemName: "circle").foregroundStyle(.tertiary)
      }
    }
    .font(.callout)
  }
}

struct Fact: View {
  let title: String
  let value: String
  let help: String?
  init(_ title: String, _ value: String, help: String? = nil) { (self.title, self.value, self.help) = (title, value, help) }
  var body: some View {
    LabeledContent(title) { Text(value).textSelection(.enabled).lineLimit(3).truncationMode(.middle).multilineTextAlignment(.trailing) }
      .font(.callout).help(help ?? value)
  }
}

struct LimitsSection: View {
  let limits: PlanLimits
  let plan: String?
  var body: some View {
    Section("Plan Limits\(plan.map { " · \($0.prefix(1).uppercased() + $0.dropFirst())" } ?? "")") { LimitRows(windows: limits.windows) }
  }
}

struct LimitRows<Window: LimitWindow>: View {
  let windows: [Window]
  var body: some View {
    ForEach(windows, id: \.key) { window in
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 1) {
          Text(window.title).lineLimit(1)
          Group {
            if window.isOver() { Text("started again, not read yet") }
            else if let reset = Time.date(window.resetsAt) { Text("resets \(Time.stamp(reset))") }
          }
          .font(.caption).foregroundStyle(.tertiary).lineLimit(1)
        }
        .layoutPriority(1)
        Spacer(minLength: 6)
        if !window.isOver() {
          Meter(percent: window.percent)
          Text("\(Int(window.percent))%").monospacedDigit().foregroundStyle(.secondary).frame(width: 40, alignment: .trailing)
        }
      }
      .font(.callout)
    }
  }
}
