import AppKit
import SwiftUI

/// Turns an agent's Markdown into text that can be selected across paragraphs, lists, tables and code.
@MainActor
enum Markdown {
  static let body = NSFont.systemFont(ofSize: 13)
  static let mono = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)

  static func plain(_ text: String, font: NSFont = body, color: NSColor = .labelColor) -> NSAttributedString {
    let style = NSMutableParagraphStyle()
    style.lineSpacing = 2
    return NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: style])
  }

  static func render(_ text: String) -> NSAttributedString {
    let options = AttributedString.MarkdownParsingOptions(
      allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
    guard let parsed = try? AttributedString(markdown: text, options: options) else { return plain(text) }
    let builder = Builder()
    for (intent, range) in parsed.runs[\.presentationIntent] {
      builder.block(intent?.components ?? [], parsed[range])
    }
    return builder.finish()
  }

  /// Blocks arrive in order, each with the list of what it is inside, innermost first.
  @MainActor
  private final class Builder {
    private let result = NSMutableAttributedString()
    private var table: (id: Int, value: NSTextTable, columns: Int, next: Int)?
    private var items: Set<Int> = []
    private var last = Block.other
    private enum Block { case item, cell, other }

    func finish() -> NSAttributedString {
      closeTable()
      if result.string.hasSuffix("\n") { result.deleteCharacters(in: NSRange(location: result.length - 1, length: 1)) }
      return result
    }

    func block(_ path: [PresentationIntent.IntentType], _ content: AttributedSubstring) {
      let style = NSMutableParagraphStyle()
      style.lineSpacing = 2
      style.paragraphSpacing = 8
      var font = Markdown.body
      var color = NSColor.labelColor
      var marker = ""
      var depth = 0
      var before: CGFloat = 0
      var row = 0
      var isHeader = false
      let isCell = path.contains { if case .tableCell = $0.kind { true } else { false } }
      if !isCell { closeTable() }
      for part in path {
        switch part.kind {
        case .header(let level):
          font = .systemFont(ofSize: [1: 18, 2: 16, 3: 14.5][level] ?? 13, weight: .semibold)
          before = result.length == 0 ? 0 : 6
        case .orderedList, .unorderedList: depth += 1
        case .listItem(let ordinal):
          // A second paragraph of the same item continues it without another marker.
          if marker.isEmpty, !items.contains(part.identity) {
            let ordered = path.contains { if case .orderedList = $0.kind { true } else { false } }
              && listKind(path, of: part) == .ordered
            marker = ordered ? "\(ordinal)." : "•"
            items.insert(part.identity)
          }
        case .blockQuote:
          color = .secondaryLabelColor
          style.textBlocks = [quote()] + style.textBlocks
        case .codeBlock: return code(content)
        case .thematicBreak: return rule()
        case .tableHeaderRow:
          isHeader = true
          font = .systemFont(ofSize: 12, weight: .semibold)
        case .tableRow(let index): row = index
        case .table(let columns):
          guard case .tableCell(let column)? = path.first(where: { if case .tableCell = $0.kind { true } else { false } })?.kind
          else { break }
          if table?.id != part.identity {
            let value = NSTextTable()
            value.numberOfColumns = columns.count
            value.layoutAlgorithm = .automaticLayoutAlgorithm
            value.collapsesBorders = true
            closeTable()
            table = (part.identity, value, columns.count, 0)
          }
          // A cell with nothing in it does not come, and the ones after it would take its place.
          let place = (isHeader ? 0 : row) * columns.count + column
          fillCells(to: place)
          table?.next = place + 1
          if let table { style.textBlocks = [cell(table.value, row: isHeader ? 0 : row, column: column, isHeader: isHeader)] }
          if !isHeader { font = .systemFont(ofSize: 12) }
          style.paragraphSpacing = 0
        default: break
        }
      }
      if depth > 0 {
        let indent = CGFloat(depth) * 20
        style.headIndent = indent
        style.firstLineHeadIndent = marker.isEmpty ? indent : indent - 16
        style.tabStops = [NSTextTab(textAlignment: .left, location: indent)]
        style.paragraphSpacing = 4
      }
      // The lines of a list and of a table stand close; what comes after them does not.
      if !isCell, depth == 0 { before = max(before, last == .cell ? 8 : last == .item ? 4 : 0) }
      style.paragraphSpacingBefore = before
      last = isCell ? .cell : depth > 0 ? .item : .other
      if !marker.isEmpty {
        result.append(NSAttributedString(string: marker + "\t", attributes: [
          .font: font, .foregroundColor: NSColor.secondaryLabelColor, .paragraphStyle: style]))
      }
      inline(content, font: font, color: color, style: style)
      result.append(NSAttributedString(string: "\n", attributes: [.font: font, .paragraphStyle: style]))
    }

    private func fillCells(to place: Int) {
      guard let table else { return }
      for index in table.next..<max(table.next, place) {
        let style = NSMutableParagraphStyle()
        style.textBlocks = [cell(table.value, row: index / table.columns, column: index % table.columns, isHeader: index < table.columns)]
        result.append(NSAttributedString(string: " \n", attributes: [.font: NSFont.systemFont(ofSize: 12), .paragraphStyle: style]))
      }
    }
    private func closeTable() {
      if let table, table.columns > 0 { fillCells(to: (table.next + table.columns - 1) / table.columns * table.columns) }
      table = nil
    }

    private enum ListKind { case ordered, unordered }
    private func listKind(_ path: [PresentationIntent.IntentType], of item: PresentationIntent.IntentType) -> ListKind {
      guard let place = path.firstIndex(where: { $0.identity == item.identity }), place + 1 < path.count,
            case .orderedList = path[place + 1].kind else { return .unordered }
      return .ordered
    }

    private func inline(_ content: AttributedSubstring, font: NSFont, color: NSColor, style: NSParagraphStyle) {
      for run in content.runs {
        var text = String(content[run.range].characters)
        var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color, .paragraphStyle: style]
        let intent = run.inlinePresentationIntent ?? []
        // Agents break lines on purpose; joining them would change what they wrote.
        if intent.contains(.softBreak) || intent.contains(.lineBreak) { text = "\u{2028}" }
        var traits: NSFontDescriptor.SymbolicTraits = []
        if intent.contains(.stronglyEmphasized) { traits.insert(.bold) }
        if intent.contains(.emphasized) { traits.insert(.italic) }
        if intent.contains(.code) {
          attributes[.font] = NSFont.monospacedSystemFont(ofSize: font.pointSize - 1, weight: .regular)
          attributes[.inlineCode] = true
        } else if !traits.isEmpty {
          let known = font.fontDescriptor.symbolicTraits
          attributes[.font] = NSFont(descriptor: font.fontDescriptor.withSymbolicTraits(known.union(traits)), size: font.pointSize) ?? font
        }
        if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
        if let link = run.link { attributes[.link] = link }
        if intent.contains(.code) { makeRoom() }
        result.append(NSAttributedString(string: text, attributes: attributes))
        if intent.contains(.code) { makeRoom() }
      }
    }
    /// Space for the edge of the surface under code, after the letter that was written last.
    private func makeRoom() {
      let last = NSRange(location: result.length - 1, length: 1)
      guard result.length > 0, result.mutableString.character(at: last.location) != 0x0A else { return }
      result.addAttribute(.kern, value: CodeLayout.edge, range: last)
    }

    private func code(_ content: AttributedSubstring) {
      var text = String(content.characters)
      if text.hasSuffix("\n") { text.removeLast() }
      let block = NSTextBlock()
      block.backgroundColor = Palette.code
      block.setContentWidth(100, type: .percentageValueType)
      for edge in [NSRectEdge.minX, .maxX] { block.setWidth(10, type: .absoluteValueType, for: .padding, edge: edge) }
      for edge in [NSRectEdge.minY, .maxY] { block.setWidth(7, type: .absoluteValueType, for: .padding, edge: edge) }
      block.setWidth(8, type: .absoluteValueType, for: .margin, edge: .maxY)
      let style = NSMutableParagraphStyle()
      style.textBlocks = [block]
      style.lineBreakMode = .byCharWrapping
      result.append(NSAttributedString(string: text + "\n", attributes: [
        .font: Markdown.mono, .foregroundColor: NSColor.labelColor, .paragraphStyle: style]))
    }

    private func quote() -> NSTextBlock {
      let block = NSTextBlock()
      // Without a width of its own a block takes what is left of the first line, and may get one letter.
      block.setContentWidth(100, type: .percentageValueType)
      block.setBorderColor(.tertiaryLabelColor, for: .minX)
      block.setWidth(2.5, type: .absoluteValueType, for: .border, edge: .minX)
      block.setWidth(10, type: .absoluteValueType, for: .padding, edge: .minX)
      for edge in [NSRectEdge.minY, .maxY] { block.setWidth(4, type: .absoluteValueType, for: .margin, edge: edge) }
      return block
    }

    private func rule() {
      let block = NSTextBlock()
      block.setContentWidth(100, type: .percentageValueType)
      block.setBorderColor(.separatorColor, for: .minY)
      block.setWidth(1, type: .absoluteValueType, for: .border, edge: .minY)
      block.setWidth(6, type: .absoluteValueType, for: .margin, edge: .minY)
      let style = NSMutableParagraphStyle()
      style.textBlocks = [block]
      style.maximumLineHeight = 6
      result.append(NSAttributedString(string: " \n", attributes: [.font: NSFont.systemFont(ofSize: 4), .paragraphStyle: style]))
    }

    private func cell(_ table: NSTextTable, row: Int, column: Int, isHeader: Bool) -> NSTextTableBlock {
      let cell = NSTextTableBlock(table: table, startingRow: row, rowSpan: 1, startingColumn: column, columnSpan: 1)
      cell.setBorderColor(.separatorColor)
      cell.setWidth(0.5, type: .absoluteValueType, for: .border)
      cell.setWidth(5, type: .absoluteValueType, for: .padding)
      if isHeader { cell.backgroundColor = Palette.code }
      return cell
    }
  }
}

extension NSAttributedString.Key {
  /// Code inside a sentence. `CodeLayout` draws what is under it.
  static let inlineCode = NSAttributedString.Key("StitchMuxInlineCode")
}

/// Puts code inside a sentence on a surface of its own, exactly as wide as its letters on every line.
/// A background of the text system fills a broken line to the edge and the indent of the next one, and
/// looks like a selection.
final class CodeLayout: NSLayoutManager {
  /// How far the surface goes past the letters.
  static let edge: CGFloat = 3
  override func drawBackground(forGlyphRange glyphs: NSRange, at origin: NSPoint) {
    super.drawBackground(forGlyphRange: glyphs, at: origin)
    NSColor.labelColor.withAlphaComponent(0.075).setFill()
    for place in places(ofCodeIn: glyphs) {
      NSBezierPath(roundedRect: place.offsetBy(dx: origin.x, dy: origin.y), xRadius: 4, yRadius: 4).fill()
    }
  }
  /// Where code stands, a place for every line it is on.
  func places(ofCodeIn glyphs: NSRange) -> [NSRect] {
    guard let storage = textStorage else { return [] }
    var places: [NSRect] = []
    storage.enumerateAttribute(.inlineCode, in: characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)) { isCode, range, _ in
      guard isCode != nil, let font = storage.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont else { return }
      let code = glyphRange(forCharacterRange: range, actualCharacterRange: nil)
      enumerateLineFragments(forGlyphRange: code) { [self] line, _, container, onLine, _ in
        let words = inked(NSIntersectionRange(code, onLine), in: storage.mutableString)
        guard words.length > 0 else { return }
        let across = boundingRect(forGlyphRange: words, in: container)
        let baseline = line.minY + location(forGlyphAt: words.location).y
        // The room kept after the last letter is already there.
        let room = words.upperBound == code.upperBound ? 0 : Self.edge
        places.append(NSRect(x: across.minX - Self.edge, y: baseline - font.ascender - 1, width: across.width + Self.edge + room, height: font.ascender - font.descender + 2))
      }
    }
    return places
  }
  /// Without the blanks at both ends: a line breaks at one, and it stays on the line.
  private func inked(_ glyphs: NSRange, in text: NSString) -> NSRange {
    var range = characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
    func isBlank(_ place: Int) -> Bool { Unicode.Scalar(text.character(at: place)).map(CharacterSet.whitespacesAndNewlines.contains) ?? false }
    while range.length > 0, isBlank(range.upperBound - 1) { range.length -= 1 }
    while range.length > 0, isBlank(range.location) { range = NSRange(location: range.location + 1, length: range.length - 1) }
    return glyphRange(forCharacterRange: range, actualCharacterRange: nil)
  }
}

enum Palette {
  static let accent = adaptive(light: (0.75, 0.33, 0.17), dark: (0.93, 0.53, 0.33))
  static let code = adaptive(light: (0.955, 0.95, 0.945), dark: (0.17, 0.165, 0.16))
  static let mine = adaptive(light: (0.945, 0.942, 0.938), dark: (0.205, 0.2, 0.195))
  static let letter = adaptive(light: (0.925, 0.945, 0.985), dark: (0.16, 0.19, 0.25))

  /// What one types in: lighter than what is around it.
  static let field = adaptive(light: (1, 1, 1), dark: (0.19, 0.188, 0.185))
  static let fieldEdge = adaptive(light: (0.76, 0.755, 0.75), dark: (0.37, 0.365, 0.36))

  private static func adaptive(light: (CGFloat, CGFloat, CGFloat), dark: (CGFloat, CGFloat, CGFloat)) -> NSColor {
    NSColor(name: nil) { appearance in
      let (r, g, b) = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
      return NSColor(srgbRed: r, green: g, blue: b, alpha: 1)
    }
  }
}

extension View {
  /// The surface of a text field, the same wherever one types.
  func field(radius: CGFloat) -> some View {
    background(Color(nsColor: Palette.field), in: .rect(cornerRadius: radius, style: .continuous))
      .overlay { RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Color(nsColor: Palette.fieldEdge)) }
  }
  /// The surface of a field that narrows a list: quieter than one that is written in, without an edge.
  func searchField() -> some View {
    padding(.horizontal, 8).padding(.vertical, 5).background(.quaternary, in: .rect(cornerRadius: 7, style: .continuous))
  }
  /// One of several to choose from.
  func choice(isOn: Bool) -> some View {
    contentShape(.rect)
      .background(isOn ? AnyShapeStyle(Color.accentColor.opacity(0.18)) : AnyShapeStyle(.quaternary.opacity(0.4)), in: .rect(cornerRadius: 9, style: .continuous))
      .overlay { RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(isOn ? Color.accentColor : .clear, lineWidth: 1) }
  }
  /// The surface of what floats over the messages, which stay visible through it.
  @ViewBuilder func floating(radius: CGFloat, tint: Color? = nil) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    if #available(macOS 26, *) { glassEffect(.regular.tint(tint), in: shape) } else {
      let edge = Color(nsColor: Palette.fieldEdge)
      switch LabVariant.current {
      case 1:
        background { shape.fill(.regularMaterial).overlay { if let tint { shape.fill(tint) } }.shadow(color: .black.opacity(0.12), radius: 5, y: 2) }.overlay { shape.strokeBorder(edge) }
      case 2:
        background { shape.fill(.regularMaterial).overlay { if let tint { shape.fill(tint) } } }.overlay { shape.strokeBorder(edge) }
      case 3:
        background {
          ZStack {
            shape.fill(.black.opacity(0.12)).blur(radius: 5).offset(y: 2)
              .mask { Rectangle().padding(-20).overlay { shape.blendMode(.destinationOut) }.compositingGroup() }
            shape.fill(.regularMaterial)
            if let tint { shape.fill(tint) }
            shape.strokeBorder(edge)
          }
        }
      default:
        background { shape.fill(.regularMaterial).overlay { if let tint { shape.fill(tint) } } }
          .overlay { shape.strokeBorder(edge) }
          .shadow(color: .black.opacity(0.12), radius: 5, y: 2)
      }
    }
  }
}

enum LabVariant { nonisolated(unsafe) static var current = 0 }
