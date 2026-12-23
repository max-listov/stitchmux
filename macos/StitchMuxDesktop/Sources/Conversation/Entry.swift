import Foundation

/// One block of a conversation as it is shown, whatever it came from: the stored transcript, the
/// live stream of a native runtime, or the app itself.
struct Entry: Equatable, Identifiable, Sendable {
  enum ToolState: Sendable { case running, done, failed, interrupted }
  struct Badge: Equatable, Sendable {
    enum Kind: Sendable { case you, human, letter, routed, keys, unverified }
    let kind: Kind
    let label: String
    var detail: String?
    var task: String?
    /// The program of who wrote.
    var agent: String?
    /// The session that wrote, and what is known of it.
    var address: String?
    var writer: Writer?
    /// Between two who write, one stands at the left.
    var isLeading = false
  }
  /// A session that wrote, the way sessions look everywhere: its project, its program and its name.
  struct Writer: Equatable, Sendable {
    let name: String
    /// Its machine, where it is not this conversation's.
    let place: String?
    let agent: String?
    let project: String?
    let face: ProjectFace?
    /// The picture of the project is here: until then its letters stand for it.
    let isPictured: Bool
  }
  struct Tool: Equatable, Sendable {
    let name: String
    let request: String?
    let state: ToolState
    let outcome: String?
    let input: String?
    let output: String?
    var agent: API.MessageSubagent?
    /// What it does, whatever runtime it belongs to.
    var step = API.Step(kind: .other, subject: nil)
    var changes: [ChangedFile] = []
    var letters: [API.MessageLetter] = []
    var pictures: [API.MessagePicture] = []
  }
  enum Kind: Equatable, Sendable {
    case user(Badge, String)
    case picture(API.MessagePicture, mine: Bool)
    case assistant(String, streaming: Bool)
    case reasoning(String, streaming: Bool)
    case tool(Tool)
    /// A line that is nobody's message: what a harness noted down on the way.
    case notice(String, isError: Bool)
    /// A line of the conversation's own making: where it begins.
    case mark(String)
    /// What follows was said on this day.
    case day(Date)
    /// Consecutive steps in one line, which opens to show them.
    case steps(StepGroup)
    /// What the agent is doing now, when no line of steps says it.
    case activity(Activity)
    /// The files a finished turn changed.
    case changes(TurnChanges)
  }
  let id: String
  let date: Date?
  var kind: Kind
  /// The stored message this block is, when a session can be rewound to it.
  var messageId: String?
  /// Its line in the transcript.
  var seq: Int?
  /// It stands under the line of the steps it belongs to.
  var isNested = false

  /// Everything a search inside the conversation looks at.
  var text: String {
    switch kind {
    case .user(_, let text), .assistant(let text, _), .reasoning(let text, _), .notice(let text, _), .mark(let text): text
    case .picture, .activity, .day: ""
    case .steps(let group): group.steps.map(\.text).joined(separator: "\n")
    case .changes(let changes): changes.files.map(\.path).joined(separator: "\n")
    case .tool(let tool): ([tool.name, tool.request, tool.outcome, tool.output] + tool.letters.map(\.text)).compactMap { $0 }.joined(separator: "\n")
    }
  }
}

/// A stored message as the blocks it is shown as. Who wrote it, what of it a harness wrote and what a
/// step does come with it: the daemon says that once for every reader.
enum Framing {
  nonisolated(unsafe) private static let address = #/^(?:[a-z]+\/[a-z]+|codex-app)@([^#\s]+)(?:#[0-9a-f-]+)?$/#.ignoresCase()

  nonisolated(unsafe) private static let program = #/^stitchmux\/(?:(cli|service)|app:([^@\s]+))@(\S+)$/#.ignoresCase()

  /// The daemon shortens an address the same way, and finds letters by it (`shortenSenderLabel`).
  static func shortSender(_ raw: String) -> String {
    let raw = raw.trimmingCharacters(in: .whitespaces)
    if let match = raw.wholeMatch(of: program) { return "\(match.3):\(match.1.map(String.init) ?? "app/\(match.2 ?? "")")" }
    return raw.wholeMatch(of: address).map { String($0.1) } ?? raw
  }

  static func entries(_ message: Message) -> [Entry] {
    let text = message.text ?? ""
    func block(_ kind: Entry.Kind) -> [Entry] { [Entry(id: message.id, date: Time.date(message.createdAt), kind: kind, seq: Int(message.seq))] }
    func note(_ line: String?) -> [Entry] { line.map { block(.notice($0, isError: false)) } ?? [] }
    switch message.kind {
    case .message where message.role == .user: return user(message, text)
    case .image where message.image != nil: return message.image.map { block(.picture($0, mine: message.role == .user)) } ?? []
    case .message, .image:
      if text.isBlank { return [] }
      // A refusal of the API stands where an answer would, and is none.
      if message.status == "error" { return block(.notice(text, isError: true)) }
      return block(message.role == .assistant ? .assistant(text, streaming: false) : .notice(text, isError: false))
    case .thinking: return text.isBlank ? [] : block(.reasoning(text, streaming: false))
    case .toolCall:
      return block(.tool(.init(
        name: message.toolName ?? "tool", request: message.text ?? message.title,
        state: message.status == "error" ? .failed : message.done ? .done : .running,
        outcome: message.result, input: message.input, output: message.resultText, agent: message.agent,
        step: message.step ?? .init(kind: .other, subject: nil), changes: message.changes ?? [], letters: message.letters ?? [],
        pictures: message.resultImages ?? [])))
    // Its call is not in what has been read: older than that, or never written.
    case .toolResult: return note(text.firstLine().map { "↳ \($0)" })
    default: return note(text.firstLine())
    }
  }

  private static func user(_ message: Message, _ text: String) -> [Entry] {
    let (badge, body) = sender(message, text)
    var said: [String] = []
    var place: (index: Int, id: String)?
    var entries: [Entry] = []
    for (index, part) in (message.parts ?? [.text(.init(text: body))]).enumerated() {
      let id = index == 0 ? message.id : "\(message.id):\(index)"
      switch part {
      case .text(let part): said.append(part.text)
      case .pasted(let part): said.append(part.text)
      case .note(let note):
        if let line = note.line { entries.append(Entry(id: id, date: Time.date(message.createdAt), kind: .notice(line, isError: false), seq: Int(message.seq))) }
        continue
      case .unrecognized: continue
      }
      if place == nil { place = (entries.count, id) }
    }
    if let place {
      entries.insert(Entry(id: place.id, date: Time.date(message.createdAt), kind: .user(badge, said.joined(separator: "\n")),
                           messageId: message.id, seq: Int(message.seq)), at: place.index)
    }
    return entries
  }

  private static func sender(_ message: Message, _ text: String) -> (Entry.Badge, String) {
    let sender = message.sender
    let unverified = sender?.verdict == .unverifiable
    guard let envelope = message.envelope else {
      if sender?.verdict == .stitchmuxKeys { return (.init(kind: .keys, label: "Typed by StitchMux"), text) }
      if unverified { return (.init(kind: .unverified, label: "Unverified", detail: sender?.reason), text) }
      return (.init(kind: .you, label: "You"), text)
    }
    let from = envelope.peer?.address ?? shortSender(envelope.from ?? envelope.application ?? "another session")
    let detail = unverified ? sender?.reason : envelope.onBehalfOf.map { "on behalf of \($0)" }
    func badge(_ kind: Entry.Badge.Kind, _ label: String, address: String? = nil) -> (Entry.Badge, String) {
      (.init(kind: unverified ? .unverified : kind, label: label, detail: detail, task: envelope.task,
             agent: address == nil ? nil : envelope.from.flatMap(Party.agent), address: address), envelope.body)
    }
    switch envelope.kind {
    case .applicationInput:
      let app = envelope.application ?? "an application"
      if unverified { return badge(.unverified, "Unverified, \(app)") }
      if envelope.attributedAuthor == .human { return app == "stitchmux-terminal" ? badge(.you, "You") : badge(.human, "Human via \(app)") }
      return badge(.routed, "Sent by \(app)")
    case .routedInput: return badge(.routed, "Input from \(from)", address: from)
    default: return badge(.letter, from, address: from)
    }
  }
}

extension String {
  var isBlank: Bool { allSatisfy(\.isWhitespace) }
}
