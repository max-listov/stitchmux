import AppKit
import SwiftUI

/// The mark of the program that holds a session, or of the maker of its model.
struct AgentIcon: View {
  let name: String?
  var size: CGFloat = 14

  var body: some View {
    if let name, let image = Self.image(name, size: size) {
      Image(nsImage: image).interpolation(.high).foregroundStyle(.primary).accessibilityLabel(Self.title(name))
    } else {
      Image(systemName: "terminal").font(.system(size: size * 0.75)).foregroundStyle(.tertiary)
        .frame(width: size, height: size).accessibilityHidden(true)
    }
  }

  nonisolated static func title(_ agent: String) -> String {
    switch agent {
    case "claude", "anthropic": "Claude Code"
    case "codex": "Codex"
    case "opencode": "OpenCode"
    case "antigravity": "Antigravity"
    case "custom": "Custom"
    case "openai", "chatgpt": "OpenAI"
    case "deepseek": "DeepSeek"
    case "gemini": "Google"
    default: agent.capitalized
    }
  }

  /// The maker of a model, or nil when the id does not say. Never a guess from the runtime.
  static func maker(_ model: String?) -> String? {
    guard var id = model?.lowercased().trimmed, !id.isEmpty else { return nil }
    if let slash = id.firstIndex(of: "/") {
      switch id[..<slash] {
      case "anthropic": return "claude"
      case "openai", "openai-chat": return "openai"
      case "deepseek": return "deepseek"
      case "google", "google-vertex": return "gemini"
      default: id = String(id[id.index(after: slash)...])
      }
    }
    if id.prefixMatch(of: #/claude|opus|sonnet|haiku|fable/#) != nil { return "claude" }
    if id.prefixMatch(of: #/gpt|chatgpt|codex|o\d/#) != nil { return "openai" }
    if id.hasPrefix("deepseek") { return "deepseek" }
    if id.hasPrefix("gemini") { return "gemini" }
    return nil
  }

  /// Accounts are named by their provider, sessions by their program.
  private static let alias = ["anthropic": "claude", "chatgpt": "openai", "google": "gemini"]
  @MainActor private static var drawn: [String: NSImage] = [:]
  @MainActor static func image(_ name: String, size: CGFloat) -> NSImage? {
    let key = "\(name) \(size)"
    if let image = drawn[key] { return image }
    guard let mark = AgentMarks.all[alias[name] ?? name], let image = Data(base64Encoded: mark.png).flatMap(NSImage.init(data:)) else { return nil }
    image.size = NSSize(width: size, height: size)
    image.isTemplate = mark.template
    drawn[key] = image
    return image
  }
  /// The mark among words, where nothing colours a template: it is drawn in the colour of the words.
  @MainActor static func inline(_ name: String, size: CGFloat) -> NSImage? {
    guard let mark = image(name, size: size) else { return nil }
    guard mark.isTemplate else { return mark }
    return NSImage(size: mark.size, flipped: false) { area in
      mark.draw(in: area)
      NSColor.labelColor.set()
      area.fill(using: .sourceAtop)
      return true
    }
  }
}

/// A share of something limited: context or a plan window.
struct Meter: View {
  let percent: Double
  var width: CGFloat = 44
  var body: some View {
    Capsule().fill(.quaternary).frame(width: width, height: 5)
      .overlay(alignment: .leading) { Capsule().fill(Self.color(percent)).frame(width: width * min(1, max(0.03, percent / 100))) }
      .accessibilityLabel("\(Int(percent)) percent")
  }
  static func color(_ percent: Double) -> Color { percent >= 90 ? .red : percent >= 70 ? .orange : .green }
}
