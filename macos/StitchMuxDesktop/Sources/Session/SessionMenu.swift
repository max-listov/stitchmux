import SwiftUI

/// Where a session can be opened. The icons show the part of the window it takes.
struct OpenItems: View {
  let id: String
  let navigation: Navigation
  var body: some View {
    Group {
      Button("Open", systemImage: "rectangle.inset.filled") { navigation.go(.session(id)) }
      Button("Open on the Right", systemImage: "rectangle.righthalf.inset.filled") { navigation.openBeside(id, .right) }
      Button("Open Below", systemImage: "rectangle.bottomhalf.inset.filled") { navigation.openBeside(id, .below) }
      Divider()
    }
    .labelStyle(.titleAndIcon)
  }
}

/// The actions a selection of sessions allows, grouped the same way everywhere.
struct SessionMenu: View {
  let sessions: [Session]
  let actions: SessionActions

  var body: some View {
    ForEach(Array(SessionAction.groups.enumerated()), id: \.offset) { index, group in
      let offered = group.filter(applies)
      if !offered.isEmpty {
        if index > 0 { Divider() }
        ForEach(offered, content: button)
      }
      if index == 2, sessions.count == 1 {
        Menu("Settings", systemImage: "slider.horizontal.3") { ForEach(SessionAction.settings.filter(applies), content: button) }
      }
    }
    // From macOS 27 a menu leaves the icons out unless it is told.
    .labelStyle(.titleAndIcon)
  }
  private func applies(_ action: SessionAction) -> Bool {
    if action.isSingle, sessions.count > 1 { return false }
    return sessions.contains { action.applies(to: $0) }
  }
  private func button(_ action: SessionAction) -> some View {
    Button(role: action.isDestructive ? .destructive : nil) { actions.run(action, on: sessions) } label: {
      Label(action.title, systemImage: action.symbol)
    }
  }
}
