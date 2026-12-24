import AppKit
import SwiftUI

/// The day of what is read, and the surface under code.
extension Checks {
  @MainActor static func days() throws {
    let marks = [Days.Mark(row: 1, date: .distantPast), .init(row: 9, date: .now)]
    func at(_ line: CGFloat, _ tops: [CGFloat]) -> Days.Current? { Days.current(marks, at: line, top: { tops[$0.row == 1 ? 0 : 1] }) }
    expect(at(100, [132, 600]) == nil, "before the first day none is named")
    expect(at(132, [132, 600]) == .init(mark: marks[0], shift: 0), "a day that reached the line is named")
    expect(at(100, [-200, 116]) == .init(mark: marks[0], shift: 16 - Days.height - Days.gap), "the next day pushes it out")
    expect(at(116, [-200, 116]) == .init(mark: marks[1], shift: 0), "and takes its place")

    let calendar = Calendar.current
    let noon = calendar.date(bySettingHour: 12, minute: 0, second: 0, of: .now) ?? .now
    func ago(_ days: Int) -> Date { calendar.date(byAdding: .day, value: -days, to: noon) ?? noon }
    expect(Time.day(noon, now: noon) == "Today" && Time.day(ago(1), now: noon) == "Yesterday", "near days have their words")
    let year = String(calendar.component(.year, from: ago(800)))
    expect(Time.day(ago(800), now: noon).contains(year) && !Time.day(noon, now: ago(-2)).contains("Today"), "another year is said")

    func entry(_ id: String, _ date: Date, _ kind: Entry.Kind) -> Entry { Entry(id: id, date: date, kind: kind) }
    let you = Entry.Badge(kind: .you, label: "You", detail: nil)
    func edit(_ path: String) -> Entry.Kind {
      .tool(.init(name: "Edit", request: path, state: .done, outcome: nil, input: nil, output: nil, step: .init(kind: .edit, subject: path),
                  changes: [.init(path: path, change: .edited, added: 1, removed: 0)]))
    }
    let said = [entry("a", ago(2), .user(you, "Fix it")), entry("b", ago(2), edit("/one")), entry("c", ago(2), edit("/two")),
                entry("d", ago(2), .assistant("Done", streaming: false)), entry("e", ago(1), .user(you, "Next"))]
    var arrangement = Arrangement()
    let rows = arrangement.rows(said.marked(top: "Beginning"), detail: .grouped, isWorking: false, since: nil).map { row in
      switch row.kind { case .mark: "top"; case .day: "day"; case .changes: "changes"; case .steps: "steps"; case .user: "user"; default: "text" }
    }
    expect(rows == ["top", "day", "user", "steps", "text", "changes", "day", "user"], "the files of a turn stand in its own day: \(rows)")

    // Code that does not fit on a line is under its letters on both, not up to the edges.
    let kit = TextKit()
    let quoted = kit.size(Markdown.render("| A | B |\n| --- | --- |\n| 1 | 2 |\n\n> Rounded per line."), width: 400).height
    expect(quoted < 110, "words that are quoted go on one line: \(quoted)")
    // A cell with nothing in it keeps its place, and an item that goes on after a list inside it keeps its number.
    let holes = Markdown.render("| | Was | Is |\n| --- | --- | --- |\n| Time | 2 | |\n| Size | | 3 |\n\nAfter")
    var cells: [String] = []
    holes.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: holes.length)) { style, range, _ in
      guard let cell = (style as? NSParagraphStyle)?.textBlocks.first as? NSTextTableBlock else { return }
      cells.append("\(cell.startingRow).\(cell.startingColumn) \((holes.string as NSString).substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines))")
    }
    expect(cells == ["0.0 ", "0.1 Was", "0.2 Is", "1.0 Time", "1.1 2", "1.2 ", "2.0 Size", "2.1 ", "2.2 3"], "every cell stands in its column: \(cells)")
    let numbers = Markdown.render("1. One\n   - inside\n\n   Still one\n2. Two").string
    expect(numbers.components(separatedBy: "1.").count == 2 && numbers.contains("2.\tTwo"), "an item has one number: \(numbers)")
    let text = Markdown.render("- Now `roundHalfEven(total, per: order)` and `a` do it")
    let size = kit.size(text, width: 170)
    let places = kit.manager.places(ofCodeIn: kit.manager.glyphRange(for: kit.container))
    let whole = text.string as NSString
    let tail = kit.manager.lineFragmentUsedRect(forGlyphAt: kit.manager.glyphIndexForCharacter(at: whole.range(of: "order)").location), effectiveRange: nil)
    expect(size.height > 30 && places.count >= 3, "the code is broken: \(places)")
    expect(places.allSatisfy { $0.minX >= tail.minX - 3 && $0.maxX <= 170 + CodeLayout.edge * 2 && $0.height < 20 }, "none fills the indent: \(places), text from \(tail.minX)")
    expect((places.last?.width ?? 99) < 16, "a letter has the place of a letter: \(places)")
    expect(text.string.isEmpty == false && text.attribute(.backgroundColor, at: whole.range(of: "round").location, effectiveRange: nil) == nil, "the text system fills nothing")
  }

  /// The words of a day stand in the middle of its pill, whatever the day is.
  @MainActor static func centers() {
    for back in [0, 1, 2, 8] {
      let pill = DayPill(floats: false)
      pill.frame.size = pill.show(.now - Double(back) * 86_400)
      guard let image = pill.bitmapImageRepForCachingDisplay(in: pill.bounds) else { return expect(false, "a pill is drawn") }
      pill.cacheDisplay(in: pill.bounds, to: image)
      let scale = CGFloat(image.pixelsWide) / pill.bounds.width
      // The sides are left out: the pill itself may be drawn there.
      let middle = Int(7 * scale)..<image.pixelsHigh - Int(7 * scale)
      let ink = (Int(4 * scale)..<image.pixelsWide - Int(4 * scale)).filter { x in middle.contains { (image.colorAt(x: x, y: $0)?.alphaComponent ?? 0) > 0.25 } }
      guard let first = ink.first, let last = ink.last else { return expect(false, "a day is written") }
      let sides = (left: CGFloat(first) / scale, right: CGFloat(image.pixelsWide - 1 - last) / scale)
      expect(abs(sides.left - sides.right) <= 1, "a day \(back) days ago stands in the middle: \(sides)")
    }
  }

  /// Two lines of a log stand at the top of its sheet, and a long log is open at its end.
  @MainActor static func logs() async {
    for count in [2, 300] {
      let host = NSHostingView(rootView: TextSheet(title: "Logs", text: (1...count).map { "10:21 line \($0)" }.joined(separator: "\n"), close: {}))
      let window = NSWindow(contentRect: NSRect(origin: .zero, size: host.fittingSize), styleMask: .borderless, backing: .buffered, defer: false)
      window.isReleasedWhenClosed = false
      window.contentView = host
      HiddenScreen.show(window)
      defer { window.close() }
      func scroll() -> NSScrollView? { host.descendants.lazy.compactMap { $0 as? NSScrollView }.first }
      /// The rows of the sheet that a line of the log is written in, from the top.
      func written() -> ClosedRange<CGFloat>? {
        guard let scroll = scroll(), let image = scroll.bitmapImageRepForCachingDisplay(in: scroll.bounds) else { return nil }
        scroll.cacheDisplay(in: scroll.bounds, to: image)
        let scale = CGFloat(image.pixelsWide) / scroll.bounds.width
        func isWritten(_ y: Int) -> Bool { (Int(12 * scale)..<Int(40 * scale)).contains { (image.colorAt(x: $0, y: y)?.alphaComponent ?? 0) > 0.5 } }
        guard let first = (0..<image.pixelsHigh).first(where: isWritten), let last = (0..<image.pixelsHigh).last(where: isWritten) else { return nil }
        return CGFloat(first) / scale...CGFloat(last) / scale
      }
      func below() -> CGFloat { scroll().map { ($0.documentView?.frame.height ?? 0) - $0.documentVisibleRect.maxY } ?? .infinity }
      await wait("a log of \(count) lines is in sight: \(written().map { "\($0)" } ?? "nothing") of \(scroll()?.frame.height ?? 0), \(below()) below") {
        guard let written = written(), let height = scroll()?.contentSize.height else { return false }
        return written.lowerBound < 30 && (count == 2 ? written.upperBound < 60 : written.upperBound > height - 40 && abs(below()) < 1)
      }
    }
  }

  /// A wheel over the conversation names the day, and it leaves again.
  @MainActor static func leafs(_ controller: ConversationController?) async {
    guard let root = controller?.view, let pill = root.descendants.lazy.compactMap({ $0 as? DayPill }).first(where: { $0.superview is Sky }),
          let scroll = root.descendants.lazy.compactMap({ $0 as? NSTableView }).first?.enclosingScrollView else { return expect(false, "the day floats somewhere") }
    centers()
    expect(pill.alphaValue == 0, "a conversation at rest names no day over itself")
    turn(scroll, by: 900)
    await wait("the day is named while one reads") { pill.alphaValue == 1 }
    expect(pill.hitTest(NSPoint(x: pill.frame.midX, y: pill.frame.midY)) == nil || pill.superview?.hitTest(.zero) == nil, "it takes no click")
    await wait("and leaves") { pill.alphaValue == 0 }

    // The composer lies over the messages: the last of them ends above it, and a wheel over it is theirs.
    guard let table = scroll.documentView as? NSTableView, let window = root.window else { return expect(false, "there are messages") }
    let covered = scroll.contentInsets.bottom
    turn(scroll, by: -50_000)
    await wait("the last message ends above the composer") { covered > 60 && table.frame.maxY - scroll.contentView.bounds.maxY + covered < 1 }
    let end = scroll.contentView.bounds.minY
    let over = window.contentView?.superview?.hitTest(root.convert(NSPoint(x: root.bounds.midX, y: root.isFlipped ? root.bounds.maxY - 30 : 30), to: nil))
    expect(over.map { !$0.isDescendant(of: scroll) } == true, "the composer is what lies there: \(over.map { "\(type(of: $0))" } ?? "nothing")")
    turn(over, by: 300)
    await wait("a wheel over the composer turns the messages") { scroll.contentView.bounds.minY < end - 100 }
    turn(scroll, by: -50_000)
    await wait("and back to the end") { scroll.contentView.bounds.minY >= end - 1 }
  }
  /// Turns the wheel, up for more than zero.
  @MainActor static func turn(_ view: NSView?, by points: Int32) {
    guard let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: points, wheel2: 0, wheel3: 0),
          let event = NSEvent(cgEvent: wheel) else { return expect(false, "there is a wheel") }
    view?.scrollWheel(with: event)
  }
}
