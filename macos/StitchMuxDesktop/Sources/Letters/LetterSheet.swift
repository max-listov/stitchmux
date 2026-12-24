import SwiftUI

struct LetterSheet: View {
  let fleet: FleetStore
  let close: () -> Void
  @ViewState private var address = ""
  @ViewState private var task = ""
  @ViewState private var text = ""
  @ViewState private var busy = false
  @ViewState private var failure: String?

  var body: some View {
    SheetFrame(title: "Write a Letter", detail: "It arrives between turns. The session must accept letters.") {
      Form {
        Picker("To", selection: $address) {
          Text("Choose a session").tag("")
          ForEach(fleet.sessions.filter { !$0.row.archived }.sorted { $0.id < $1.id }) { Text($0.id).tag($0.id) }
        }
        TextField("Task", text: $task, prompt: Text("optional"))
      }
      .formStyle(.columns)
      TextEditor(text: $text).font(.body).frame(height: 160).padding(6).field(radius: 7)
      if let failure { Text(failure).foregroundStyle(.red).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
    } buttons: {
      if busy { ProgressView().controlSize(.small) }
      Button("Cancel", role: .cancel, action: close).keyboardShortcut(.cancelAction)
      Button("Send") { send() }.keyboardShortcut(.return, modifiers: .command).disabled(busy || address.isEmpty || text.isBlank)
    }
  }
  private func send() {
    busy = true
    failure = nil
    Task {
      do {
        let receipt = try await fleet.control.sendLetter(to: address, text: text, task: task.isBlank ? nil : task.trimmed)
        if receipt.state == .refused || receipt.state == .undelivered { failure = receipt.note ?? "It was not delivered." } else { close() }
      } catch { failure = Trouble.text(error) }
      busy = false
    }
  }
}
