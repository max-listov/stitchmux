import AppKit
import SwiftUI

/// Pictures of the sessions this Mac really has: every page and every conversation, at its end and
/// further up. Invented data has only what somebody thought of; these pictures find the rest.
/// Behind the app is a door that only readings pass (`scripts/desktop/reading.ts`).
@MainActor struct Live {
  let launcher: Launcher
  let fleet: FleetStore
  let notifier: Notifier
  let folder: URL

  func look() async throws {
    let memory = UserDefaults(suiteName: "StitchMux.Snapshots") ?? .standard
    for (look, appearance) in [("dark", NSAppearance.Name.darkAqua), ("light", .aqua)] {
      NSApp.appearance = NSAppearance(named: appearance)
      memory.removePersistentDomain(forName: "StitchMux.Snapshots")
      let state = PanelState()
      state.isOpen = true
      let panel = PanelView(launcher: launcher, state: state, open: { _ in }, chooseAll: {}, quit: {})
      try await Snapshot.save(Snapshot.alone(panel), file("panel", look))
      let launching = PanelState()
      launching.isOpen = true
      launching.isLaunching = true
      try await Snapshot.save(Snapshot.alone(PanelView(launcher: launcher, state: launching, open: { _ in }, chooseAll: {}, quit: {})), file("panel-new", look))

      let main = MainWindow(fleet: fleet, notifier: notifier, navigation: Navigation(defaults: memory))
      fleet.onChange = { main.follow() }
      let window = main.prepare()
      window.setContentSize(NSSize(width: 1440, height: 900))
      HiddenScreen.show(window)
      for place in Place.pages {
        main.go(place)
        // Other machines answer over the network, and a month of usage is counted.
        try await pause(place == .usage || place == .machines ? 9_000 : 4_000)
        try await Snapshot.save(window, file("page-" + place.title.lowercased().replacingOccurrences(of: " ", with: "-"), look))
      }
      let sessions = look == "dark" ? fleet.sessions : Array(fleet.sessions.prefix(3))
      for (index, session) in sessions.enumerated() {
        main.navigation.showsInspector = index % 3 == 0
        main.go(.session(session.id))
        try await pause(3_500)
        let name = "session-" + session.id.map { $0.isLetter || $0.isNumber || $0 == "-" ? String($0) : "_" }.joined()
        try await Snapshot.save(window, file(name, look))
        guard look == "dark", let scroll = main.board?.focused.flatMap({ Snapshot.messages($0.view) }) else { continue }
        for _ in 0..<6 {
          try Snapshot.turn(scroll, by: 900)
          try await pause(150)
        }
        try await pause(900)
        try await Snapshot.save(window, file(name + "-up", look))
      }
      window.close()
    }
  }

  private func file(_ name: String, _ look: String) -> URL { folder.appending(path: "\(name)-\(look).png") }
  private func pause(_ milliseconds: Int) async throws { try await Task.sleep(for: .milliseconds(milliseconds)) }
}
