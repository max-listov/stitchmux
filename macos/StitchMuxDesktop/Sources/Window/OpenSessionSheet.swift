import SwiftUI

/// Goes to a session by a few letters of its name. ⌥ opens it beside the one on screen.
struct OpenSessionSheet: View {
  let fleet: FleetStore
  let title: String
  let close: () -> Void
  let open: (_ id: String, _ beside: Bool) -> Void
  let beside: Bool
  @ViewState private var words = ""
  @ViewState private var chosen: String?
  @FocusState private var focused: Bool

  private var found: [Session] {
    fleet.sessions.filter { $0.presence != .archived && $0.matches(words) }
      .sorted { ($0.presence.rank, $0.name.lowercased()) < ($1.presence.rank, $1.name.lowercased()) }
  }

  var body: some View {
    let found = found
    SheetFrame(title: title, width: 460) {
      TextField("Name, project or machine", text: $words).textFieldStyle(.roundedBorder).focused($focused)
        .onSubmit { take(found) }
        .onKeyPress(.downArrow) { move(1, in: found) }
        .onKeyPress(.upArrow) { move(-1, in: found) }
        .onChange(of: words) { chosen = nil }
      ScrollViewReader { reader in
        List(selection: $chosen) {
          ForEach(found) { SessionLine(session: $0, busy: nil, showsMachine: true, isShown: false).tag($0.id) }
        }
        .listStyle(.plain).frame(height: 300)
        .overlay { if found.isEmpty { ContentUnavailableView.search(text: words) } }
        .onChange(of: chosen) { if let chosen { reader.scrollTo(chosen) } }
      }
    } buttons: {
      Button("Cancel", role: .cancel, action: close).keyboardShortcut(.cancelAction)
      if !beside { Button("Open on the Right") { take(found, beside: true) }.keyboardShortcut(.return, modifiers: .option).disabled(found.isEmpty) }
      Button(beside ? "Open on the Right" : "Open") { take(found) }.keyboardShortcut(.defaultAction).disabled(found.isEmpty)
    }
    .onAppear { focused = true }
  }

  private func move(_ step: Int, in list: [Session]) -> KeyPress.Result {
    guard !list.isEmpty else { return .ignored }
    let now = list.firstIndex { $0.id == chosen } ?? (step > 0 ? -1 : 0)
    chosen = list[min(max(now + step, 0), list.count - 1)].id
    return .handled
  }
  private func take(_ list: [Session], beside: Bool? = nil) {
    guard let id = chosen ?? list.first?.id else { return }
    close()
    open(id, beside ?? self.beside)
  }
}
