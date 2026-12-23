import AppKit

/// How an entry is laid out at a width: its text and how tall it is.
@MainActor
final class EntryLayout {
  static let maximumWidth: CGFloat = 780
  static let margin: CGFloat = 22
  /// Kept free at the right for the button that jumps to the end: it must not lie on words.
  static let gutter: CGFloat = 44
  nonisolated static let bubble = NSSize(width: 13, height: 10)
  static let header: CGFloat = 19
  static let nesting: CGFloat = 18
  /// A long message shows this much of itself until it is opened, and the line that opens it.
  static let cut: CGFloat = 7 * 18
  nonisolated static let more: CGFloat = 24
  static let above: CGFloat = 16
  static let below: CGFloat = 10
  static let step: CGFloat = 24

  private struct Height { let entry: Entry; let width: CGFloat; let expanded: Bool; let value: CGFloat }
  private var heights: [String: Height] = [:]
  private final class Text { let entry: Entry; let value: NSAttributedString; init(_ e: Entry, _ v: NSAttributedString) { entry = e; value = v } }
  /// Laid out text is large; heights are not. Only what was near the screen lately keeps its text.
  private let texts: NSCache<NSString, Text> = { let cache = NSCache<NSString, Text>(); cache.countLimit = 160; return cache }()
  private let ruler = TextKit()
  private let readsVoice = VoiceStore.shared.isOn
  private var spoken: [String: VoiceNote.Spoken] = [:]
  var expanded: Set<String> = []
  /// Addresses of pictures that were asked for and did not come.
  private var unreadable: Set<String> = []

  static func content(_ width: CGFloat) -> (x: CGFloat, width: CGFloat) {
    let inner = max(120, min(maximumWidth, width - margin - gutter))
    return (max(margin, min((width - inner) / 2, width - gutter - inner).rounded()), inner)
  }

  /// The place of a row's content: under the line of its steps it stands further in.
  static func content(_ entry: Entry, _ width: CGFloat) -> (x: CGFloat, width: CGFloat) {
    let (x, inner) = content(width)
    return entry.isNested ? (x + nesting, inner - nesting) : (x, inner)
  }

  /// A message somebody sent: a card at the right, as wide as its words.
  struct Card {
    var width: CGFloat
    var header: CGFloat
    var text: CGFloat
    var strip: CGFloat
    var isLong = false
    var isCut = false
    var height: CGFloat { bubble.height * 2 + header + text + strip + (isLong ? more : 0) }
  }
  func card(_ entry: Entry, _ content: CGFloat) -> Card {
    guard case .user(let badge, _) = entry.kind else { return Card(width: content, header: 0, text: 0, strip: 0) }
    let room = (min(content * 0.84, 620) - Self.bubble.width * 2).rounded(.down)
    let notes = voice(entry)?.notes ?? []
    let words = text(entry).length == 0 ? .zero : ruler.size(text(entry), width: room)
    let header = badge.kind == .you ? 0 : Self.header
    let inner = min(room, max(words.width + 1, notes.isEmpty ? 0 : VoiceStrip.width(notes, room: room), header > 0 ? ceil(badge.title.size().width) + 5 : 0))
    let strip = VoiceStrip.height(notes, width: inner)
    let short = VoiceStrip.height(notes, width: inner, rows: 1)
    // Two more lines are shown rather than hidden behind a line of the same size.
    let isTall = words.height > Self.cut + 42
    let isLong = isTall || strip > short
    let isCut = isLong && !expanded.contains(entry.id)
    return Card(width: inner + Self.bubble.width * 2, header: header, text: isCut && isTall ? Self.cut : words.height,
                strip: isCut ? short : strip, isLong: isLong, isCut: isCut)
  }

  func lose(_ picture: API.MessagePicture, of id: String) {
    unreadable.insert(picture.address)
    heights[id] = nil
  }
  func forget(except ids: Set<String>) {
    heights = heights.filter { ids.contains($0.key) }
    spoken = spoken.filter { ids.contains($0.key) }
  }

  /// The recordings a message was dictated in, when Gecko Voice is on this Mac.
  func voice(_ entry: Entry) -> VoiceNote.Spoken? {
    guard readsVoice, case .user(_, let text) = entry.kind else { return nil }
    if let known = spoken[entry.id] { return known }
    let value = VoiceNote.read(text)
    spoken[entry.id] = value
    return value
  }

  func height(_ entry: Entry, width: CGFloat) -> CGFloat {
    let content = Self.content(entry, width).width
    let open = expanded.contains(entry.id)
    if let known = heights[entry.id], known.width == content, known.expanded == open, known.entry == entry { return known.value }
    let value: CGFloat = switch entry.kind {
    case .mark: 38
    case .day: DayRow.height
    case .notice, .tool, .reasoning: Self.step + (open ? measure(entry, content - 24) + 16 : 0)
    case .picture(let picture, _):
      (picture.unavailable == nil && !unreadable.contains(picture.address) ? PictureRow.height : 17) + 14
    case .assistant: measure(entry, content) + 16
    case .user: card(entry, content).height + Self.above + Self.below
    case .steps(let group): group.activity == nil && !group.pictures.isEmpty ? 36 : 32
    case .activity: 32
    case .changes(let changes): ChangesRow.height(changes)
    }
    heights[entry.id] = Height(entry: entry, width: content, expanded: open, value: ceil(value))
    return ceil(value)
  }

  private func measure(_ entry: Entry, _ width: CGFloat) -> CGFloat { ruler.size(text(entry), width: width).height }

  func text(_ entry: Entry) -> NSAttributedString {
    if let known = texts.object(forKey: entry.id as NSString), known.entry == entry { return known.value }
    let value: NSAttributedString = switch entry.kind {
    case .assistant(let text, _): Markdown.render(text)
    case .user(_, let text): voice(entry).map(VoiceMark.text) ?? Markdown.plain(text)
    case .picture, .steps, .activity, .changes, .day: NSAttributedString()
    case .reasoning(let text, _), .notice(let text, _), .mark(let text):
      Markdown.plain(text, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
    case .tool(let tool): Self.details(tool)
    }
    texts.setObject(Text(entry, value), forKey: entry.id as NSString)
    return value
  }

  private static func details(_ tool: Entry.Tool) -> NSAttributedString {
    let result = NSMutableAttributedString()
    func part(_ title: String, _ text: String?) {
      guard let text, !text.isBlank else { return }
      if result.length > 0 { result.append(Markdown.plain("\n\n", font: .systemFont(ofSize: 6))) }
      result.append(Markdown.plain(title + "\n", font: .systemFont(ofSize: 10.5, weight: .semibold), color: .secondaryLabelColor))
      result.append(Markdown.plain(text.trimmingCharacters(in: .newlines), font: Markdown.mono))
    }
    part("Request", readable(tool.input) ?? tool.request)
    part("Result", tool.output ?? tool.outcome)
    if result.length == 0 { result.append(Markdown.plain("Nothing recorded yet", color: .secondaryLabelColor)) }
    return result
  }

  /// A single argument is shown as it is; several, one under another.
  private static func readable(_ input: String?) -> String? {
    guard let input else { return nil }
    guard let value = try? JSONSerialization.jsonObject(with: Data(input.utf8)) as? [String: Any] else { return input }
    let lines = value.sorted { $0.key < $1.key }.map { key, value in (key, value as? String ?? "\(value)") }
    return lines.count == 1 ? lines[0].1 : lines.map { "\($0.0): \($0.1)" }.joined(separator: "\n")
  }
}

/// The text system one row needs. Tables and code blocks are drawn by TextKit 1 only.
@MainActor
final class TextKit {
  let storage = NSTextStorage()
  let manager = CodeLayout()
  let container = NSTextContainer()

  init() {
    storage.addLayoutManager(manager)
    manager.addTextContainer(container)
    // Code at either end of a line has a surface that goes past it, and nothing is drawn outside a container.
    container.lineFragmentPadding = CodeLayout.edge
    container.widthTracksTextView = false
  }

  func size(_ text: NSAttributedString, width: CGFloat) -> NSSize {
    container.size = NSSize(width: width + CodeLayout.edge * 2, height: .greatestFiniteMagnitude)
    storage.setAttributedString(text)
    manager.ensureLayout(for: container)
    let used = manager.usedRect(for: container)
    return NSSize(width: ceil(used.maxX - CodeLayout.edge * 2), height: ceil(used.height))
  }
}
