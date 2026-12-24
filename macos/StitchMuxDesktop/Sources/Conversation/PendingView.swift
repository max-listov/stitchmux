import SwiftUI

/// What the agent waits for a person to decide: a menu of a terminal session, or a request of a
/// native runtime.
struct PendingView: View {
  let conversation: Conversation
  @ViewState private var failure: String?
  @ViewState private var busy = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let menu = conversation.menu?.menu { terminal(menu) }
      ForEach(conversation.native?.pending ?? []) { request in
        RequestCard(request: request, busy: busy) { decision, answers in
          act { try await conversation.answer(request, decision: decision, answers: answers) }
        }
      }
      if let failure { Text(failure).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    }
  }

  private func terminal(_ menu: TerminalMenu) -> some View {
    Card(title: menu.title, symbol: menu.permission != nil ? "hand.raised.fill" : "questionmark.circle.fill") {
      if let detail = menu.detail, !detail.isEmpty {
        if let hidden = menu.permission?.hiddenLines, hidden > 0 {
          Text("\(Amount.count(hidden, "more line")) above, in the terminal").font(.callout).foregroundStyle(.secondary)
        }
        ScrollView { Text(detail).font(.system(size: 12, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
          .frame(maxHeight: 220).fixedSize(horizontal: false, vertical: true)
      }
      if let seconds = menu.permission?.autoDenySeconds {
        Label("Refused by itself in \(Time.running(Double(seconds)))", systemImage: "timer").font(.callout.monospacedDigit()).foregroundStyle(.orange)
      }
      if menu.options.isEmpty { Text("Answer it in the terminal.").font(.callout).foregroundStyle(.secondary) }
      ForEach(Array(menu.options.enumerated()), id: \.element.id) { index, option in
        Button {
          act { try await conversation.choose(option) }
        } label: {
          Text(option.label).frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(ChoiceStyle(isSelected: index == menu.selected.map(Int.init)))
        .disabled(busy)
      }
    }
  }

  private func act(_ work: @escaping () async throws -> Void) {
    busy = true
    failure = nil
    Task {
      do { try await work() } catch { failure = Trouble.text(error) }
      busy = false
    }
  }
}

private struct Card<Content: View>: View {
  let title: String
  let symbol: String
  @ViewBuilder let content: Content
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Label { Text(title).font(.headline).textSelection(.enabled) } icon: { Image(systemName: symbol).foregroundStyle(.orange) }
        .fixedSize(horizontal: false, vertical: true)
      content
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
    .floating(radius: 12, tint: .orange.opacity(0.12))
  }
}

private struct ChoiceStyle: ButtonStyle {
  let isSelected: Bool
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.padding(.horizontal, 10).padding(.vertical, 6)
      .background(configuration.isPressed ? Color.accentColor.opacity(0.25) : isSelected ? Color.accentColor.opacity(0.13) : Color.primary.opacity(0.05),
                  in: .rect(cornerRadius: 6, style: .continuous))
      .contentShape(.rect)
  }
}

private struct RequestCard: View {
  let request: PendingRequest
  let busy: Bool
  let answer: (_ decision: API.Decision?, _ answers: [String: [String]]?) -> Void
  @ViewState private var chosen: [String: Set<String>] = [:]
  @ViewState private var typed: [String: String] = [:]

  var body: some View {
    Card(title: title, symbol: request.kind == .approval ? "hand.raised.fill" : "questionmark.circle.fill") {
      if let reason = request.reason, !reason.isEmpty {
        ScrollView { Text(reason).font(.system(size: 12, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
          .frame(maxHeight: 160).fixedSize(horizontal: false, vertical: true)
      }
      if let scope = request.scope, !scope.requested.patterns.isEmpty {
        Text("\(scope.operation): \(scope.requested.patterns.joined(separator: ", "))").font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
      }
      if let warning = request.warning { Label(warning, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.orange) }
      ForEach(request.questions) { question($0) }
      HStack {
        if request.kind == .input {
          Button("Send Answer") { answer(nil, answers) }.keyboardShortcut(.defaultAction).disabled(!complete)
        } else {
          ForEach(request.decisions, id: \.self) { decision in
            if decision == .accept {
              Button("Allow") { answer(decision, nil) }.buttonStyle(.borderedProminent)
            } else {
              Button(Self.title(decision)) { answer(decision, nil) }
            }
          }
        }
      }
      .disabled(busy)
    }
  }

  private var title: String {
    guard request.kind == .approval else { return request.questions.count == 1 ? request.questions[0].question : "The agent has questions" }
    return switch request.approvalKind {
    case .command: "Allow this command?"
    case .file: "Allow these changes?"
    default: "The agent asks for permission"
    }
  }
  private static func title(_ decision: API.Decision) -> String {
    switch decision {
    case .acceptForSession: "Allow for This Session"
    case .decline: "Deny"
    case .cancel: "Deny and Stop"
    default: decision.rawValue.capitalized
    }
  }

  @ViewBuilder private func question(_ question: PendingQuestion) -> some View {
    if request.questions.count > 1 { Text(question.question).fontWeight(.medium).fixedSize(horizontal: false, vertical: true) }
    ForEach(question.options ?? [], id: \.label) { option in
      let value = option.value ?? option.label
      let on = chosen[question.id]?.contains(value) == true
      Button { choose(question, value) } label: {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Image(systemName: on ? "checkmark.circle.fill" : "circle").foregroundStyle(on ? Color.accentColor : .secondary)
          VStack(alignment: .leading, spacing: 2) {
            Text(option.label)
            if !option.description.isEmpty { Text(option.description).font(.callout).foregroundStyle(.secondary) }
          }
          Spacer(minLength: 0)
        }
      }
      .buttonStyle(ChoiceStyle(isSelected: on))
    }
    if question.isOther || question.options?.isEmpty != false {
      let binding = Binding(get: { typed[question.id] ?? "" }, set: { typed[question.id] = $0 })
      if question.isSecret { SecureField("Answer", text: binding) } else {
        TextField(question.options?.isEmpty == false ? "Another answer" : "Answer", text: binding, axis: .vertical)
          .textFieldStyle(.plain).padding(.horizontal, 10).padding(.vertical, 6).field(radius: 6)
      }
    }
  }

  private func choose(_ question: PendingQuestion, _ value: String) {
    var values = chosen[question.id] ?? []
    if values.remove(value) == nil {
      if question.multiple != true { values = [] }
      values.insert(value)
    }
    chosen[question.id] = values
  }
  private var answers: [String: [String]] {
    Dictionary(uniqueKeysWithValues: request.questions.map { question in
      let other = (typed[question.id] ?? "").trimmed
      let options = (question.options ?? []).map { $0.value ?? $0.label }.filter { chosen[question.id]?.contains($0) == true }
      return (question.id, options + (other.isEmpty ? [] : [other]))
    })
  }
  private var complete: Bool { answers.values.allSatisfy { !$0.isEmpty } }
}
