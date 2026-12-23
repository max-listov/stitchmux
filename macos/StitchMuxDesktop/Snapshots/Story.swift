import AppKit
import SwiftUI

/// The pictures of the README, one story in steps: `docs/assets/app-*.webp` are made of them.
@MainActor struct Story {
  let launcher: Launcher
  let fleet: FleetStore
  let main: MainWindow
  let folder: URL

  func tell() async throws {
    try await opened()
    try await answer()
    try await conversation()
    try await usage()
  }

  /// The menu bar opens the panel, and the panel opens the window.
  private func opened() async throws {
    let stage = try Stage(NSSize(width: 1360, height: 800))
    stage.place(SceneryBar(waiting: fleet.attention.count), at: .zero, size: NSSize(width: 1360, height: SceneryBar.height))
    let window = main.prepare()
    main.go(.sessions)
    show(sidebar: false)
    stage.place(window, at: CGPoint(x: 36, y: 156), size: NSSize(width: 876, height: 452))
    let state = PanelState()
    state.isOpen = true
    let panel = stage.place(PanelView(launcher: launcher, state: state, open: { _ in }, chooseAll: {}, quit: {}), at: CGPoint(x: 960, y: SceneryBar.height + 5), shadow: true)
    let click = stage.note("One click: who waits for you", step: 1, at: CGPoint(x: 460, y: 62))
    stage.arrow(from: CGPoint(x: click.maxX, y: click.midY - 12), to: CGPoint(x: 1038, y: 18), bend: CGPoint(x: 950, y: 18))
    let every = stage.note("Every session, on every machine", step: 2, at: CGPoint(x: 190, y: 676))
    stage.arrow(from: CGPoint(x: every.maxX - 2, y: every.midY), to: CGPoint(x: 760, y: 620), bend: CGPoint(x: 760, y: 712))
    try await pause(1_800)
    // The first of its buttons is not the one a person is at.
    panel.makeFirstResponder(nil)
    try await finish(stage, "app-opened", key: panel)
  }

  /// A new worker on the left, and one that asks on the right.
  private func answer() async throws {
    let stage = try Stage(NSSize(width: 1280, height: 860))
    let state = PanelState()
    state.isOpen = true
    state.isLaunching = true
    stage.place(PanelView(launcher: launcher, state: state, open: { _ in }, chooseAll: {}, quit: {}), at: CGPoint(x: 40, y: 150), shadow: true)
    let window = main.prepare()
    main.go(.session("desk:catalog-search"))
    show(sidebar: false)
    stage.place(window, at: CGPoint(x: 470, y: 150), size: NSSize(width: 770, height: 660))
    stage.note("Pick a folder, it starts", step: 3, at: CGPoint(x: 28, y: 40))
    stage.arrow(from: CGPoint(x: 374, y: 84), to: CGPoint(x: 330, y: 142), bend: CGPoint(x: 372, y: 124))
    // Beside the short lines of the message, over the question.
    let asks = stage.note("It asks before a risky step", step: 4, at: CGPoint(x: 800, y: 232))
    stage.arrow(from: CGPoint(x: asks.minX - 2, y: asks.midY + 6), to: CGPoint(x: 748, y: 336), bend: CGPoint(x: 750, y: 272))
    try await pause(1_800)
    try await finish(stage, "app-answer", key: window)
  }

  /// A letter that another agent wrote, and a release with every stage of it.
  private func conversation() async throws {
    let stage = try Stage(NSSize(width: 1360, height: 900))
    let window = main.prepare()
    main.go(.session("desk:checkout-tests"))
    show(sidebar: false)
    stage.place(window, at: CGPoint(x: 440, y: 40), size: NSSize(width: 880, height: 820))
    try await pause(1_500)
    guard main.board?.focused?.find("Which rounding do", backwards: true) == true else { throw Command.Failure(text: "The conversation has no letter") }
    try await pause(700)
    try Snapshot.pressFirstLine(of: main.board?.focused?.view, in: window)
    try await pause(900)
    let letter = stage.note("Agents write to each other", step: 5, at: CGPoint(x: 24, y: 96))
    stage.arrow(from: CGPoint(x: letter.midX + 20, y: letter.maxY - 6), to: CGPoint(x: 648, y: 196), bend: CGPoint(x: 280, y: 200))
    let release = stage.note("A release, stage by stage", step: 6, at: CGPoint(x: 28, y: 420))
    stage.arrow(from: CGPoint(x: release.midX + 20, y: release.maxY - 6), to: CGPoint(x: 482, y: 560), bend: CGPoint(x: 260, y: 560))
    try await finish(stage, "app-conversation", key: window)
  }

  private func usage() async throws {
    let stage = try Stage(NSSize(width: 1360, height: 1046))
    let window = main.prepare()
    main.go(.usage)
    show(sidebar: false)
    stage.place(window, at: CGPoint(x: 350, y: 40), size: NSSize(width: 970, height: 966))
    let price = stage.note("Work at API prices", step: 7, at: CGPoint(x: 18, y: 76))
    stage.arrow(from: CGPoint(x: price.midX + 20, y: price.maxY - 6), to: CGPoint(x: 362, y: 190), bend: CGPoint(x: 206, y: 196))
    let hour = stage.note("Who spends now", step: 8, at: CGPoint(x: 14, y: 400))
    stage.arrow(from: CGPoint(x: hour.midX + 20, y: hour.maxY - 6), to: CGPoint(x: 362, y: 540), bend: CGPoint(x: 206, y: 546))
    let paid = stage.note("What a plan returns", step: 9, at: CGPoint(x: 14, y: 730))
    stage.arrow(from: CGPoint(x: paid.midX + 20, y: paid.maxY - 6), to: CGPoint(x: 362, y: 870), bend: CGPoint(x: 206, y: 876))
    try await pause(1_800)
    try await finish(stage, "app-usage", key: window)
  }

  private func show(sidebar: Bool) {
    let columns = (main.prepare().contentViewController as? NSSplitViewController)?.splitViewItems
    columns?.first?.isCollapsed = !sidebar
    main.navigation.showsInspector = false
  }

  private func finish(_ stage: Stage, _ name: String, key: NSWindow) async throws {
    try await stage.photograph(folder.appending(path: "\(name).png"), key: key)
    stage.clear()
  }

  private func pause(_ milliseconds: Int) async throws { try await Task.sleep(for: .milliseconds(milliseconds)) }
}
