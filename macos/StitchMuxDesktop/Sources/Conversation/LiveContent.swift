import Foundation

/// What a native runtime is saying now, before its transcript has it.
struct LiveContent {
  struct Item {
    var kind: API.ContentRecordKind
    var turn: String?
    var id: String
    var revision: Int64
    var text: String
    /// Where the next part begins, in UTF-8 bytes of the whole text.
    var end: Int64
    var complete: Bool
    var status: String?
    var tool: ToolObservation?
    var date: Date?
  }
  private(set) var items: [Item] = []
  private var places: [String: Int] = [:]

  mutating func apply(_ snapshot: NativeSnapshot) {
    if [.initial, .generation, .context].contains(snapshot.reset) { self = LiveContent() }
    for record in snapshot.baseline + snapshot.records { apply(record) }
  }

  private mutating func apply(_ record: ContentRecord) {
    let key = "\(record.turnId ?? "")\u{0}\(record.itemId)"
    let text = record.text ?? ""
    let fresh = Item(
      kind: record.kind, turn: record.turnId, id: record.itemId, revision: record.revision, text: text,
      end: record.offsetBytes + Int64(text.utf8.count), complete: record.complete, status: record.status,
      tool: record.tool, date: Time.date(record.at))
    guard let place = places[key] else {
      places[key] = items.count
      items.append(fresh)
      if record.kind == .terminal { finish(record.turnId) }
      return
    }
    var item = items[place]
    guard record.revision >= item.revision else { return }
    switch record.operation {
    case .lifecycle: if record.text != nil { (item.text, item.end) = (text, fresh.end) }
    case .append where record.revision == item.revision:
      // The part may repeat bytes that are already here.
      let known = Int(item.end - record.offsetBytes)
      if known < text.utf8.count {
        item.text += known > 0 ? String(decoding: Array(text.utf8.dropFirst(known)), as: UTF8.self) : text
        item.end = fresh.end
      }
    default: (item.text, item.end) = (text, fresh.end)
    }
    item.revision = record.revision
    item.complete = item.complete || record.complete
    item.status = record.status ?? item.status
    if let tool = record.tool { item.tool = tool.over(item.tool) }
    items[place] = item
    if record.kind == .terminal { finish(record.turnId) }
  }

  private mutating func finish(_ turn: String?) {
    for index in items.indices where items[index].turn == turn { items[index].complete = true }
  }

  /// Forgets what the stored conversation already shows. An unfinished turn stays: its transcript
  /// is written as it goes, and the two are matched by the tool calls and the words they share.
  func entries(besides stored: [Message]) -> [Entry] {
    guard !items.isEmpty else { return [] }
    let tools = Set(stored.compactMap(\.toolCallId))
    var said: [String: Int] = [:]
    for message in stored.suffix(400) where message.role == .assistant || message.kind == .thinking {
      if let text = message.text?.trimmed { said[text, default: 0] += 1 }
    }
    var shown = items.compactMap { item -> (turn: String?, entry: Entry, stored: Bool)? in
      if let call = item.tool?.callId, tools.contains(call) { return entry(item).map { (item.turn, $0, true) } }
      let text = item.text.trimmed
      if item.complete, let count = said[text], count > 0, !text.isEmpty {
        said[text] = count - 1
        return entry(item).map { (item.turn, $0, true) }
      }
      return entry(item).map { (item.turn, $0, false) }
    }
    // Whatever comes before the last stored block of a turn is stored too, or was never meant to be.
    if let last = shown.lastIndex(where: \.stored) { shown.removeSubrange(...last) }
    return shown.map(\.entry)
  }

  private func entry(_ item: Item) -> Entry? {
    func block(_ kind: Entry.Kind) -> Entry { Entry(id: "live:\(item.turn ?? ""):\(item.id)", date: item.date, kind: kind) }
    switch item.kind {
    case .assistant: return item.text.isBlank ? nil : block(.assistant(item.text, streaming: !item.complete))
    case .reasoningSummary: return item.text.isBlank ? nil : block(.reasoning(item.text, streaming: !item.complete))
    case .tool:
      return item.tool.map { tool in
        let state: Entry.ToolState = switch (tool.lifecycle, tool.outcome) {
        case (.pending, _), (.running, _): .running
        case (_, .failed), (_, .declined): .failed
        case (_, .interrupted): .interrupted
        default: .done
        }
        return block(.tool(.init(name: tool.name ?? "tool", request: tool.title ?? tool.input, state: state,
                                 outcome: tool.summary, input: tool.input, output: tool.output,
                                 step: tool.step ?? .init(kind: .other, subject: nil), changes: tool.changes ?? [])))
      }
    case .terminal: return item.status == "failed" && !item.text.isBlank ? block(.notice(item.text, isError: true)) : nil
    default: return nil
    }
  }
}

extension String {
  var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

extension ToolObservation {
  /// A later observation of the same call names only what it learned.
  func over(_ before: ToolObservation?) -> ToolObservation {
    guard let before else { return self }
    var tool = self
    tool.callId = callId ?? before.callId
    tool.name = name ?? before.name
    tool.outcome = outcome == .unknown ? before.outcome : outcome
    tool.exitCode = exitCode ?? before.exitCode
    tool.title = title ?? before.title
    tool.summary = summary ?? before.summary
    tool.input = input ?? before.input
    tool.output = output ?? before.output
    tool.step = step ?? before.step
    tool.changes = changes ?? before.changes
    return tool
  }
}
