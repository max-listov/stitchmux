import AppKit
import SwiftUI

/// The frame every sheet shares: a title, the content and its buttons.
struct SheetFrame<Content: View, Buttons: View>: View {
  let title: String
  var detail: String?
  var width: CGFloat = 520
  @ViewBuilder let content: Content
  @ViewBuilder let buttons: Buttons
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.title3.weight(.semibold))
        if let detail { Text(detail).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      }
      content
      HStack { Spacer(); buttons }
    }
    .padding(20).frame(width: width)
  }
}

/// Text to read and copy: a terminal screen, a stored conversation.
struct TextSheet: View {
  nonisolated(unsafe) static var variant = 0
  let title: String
  let text: String
  let close: () -> Void
  var body: some View {
    SheetFrame(title: title, width: 820) {
      Group {
        let words = Text(text.isEmpty ? "Nothing" : text).font(.system(size: 11.5, design: .monospaced)).textSelection(.enabled).padding(12)
        switch Self.variant {
        case 1: ScrollView([.vertical, .horizontal]) { words }.defaultScrollAnchor(.bottomLeading)
        case 2:
          if #available(macOS 15, *) {
            ScrollView([.vertical, .horizontal]) { words }.defaultScrollAnchor(.topLeading, for: .alignment).defaultScrollAnchor(.bottomLeading, for: .initialOffset)
          }
        case 3:
          GeometryReader { room in
            ScrollView([.vertical, .horizontal]) { words.frame(minWidth: room.size.width, minHeight: room.size.height, alignment: .topLeading) }.defaultScrollAnchor(.bottomLeading)
          }
        case 4: ScrollView([.vertical, .horizontal]) { words.frame(maxWidth: .infinity, alignment: .topLeading) }
        default: ScrollView([.vertical, .horizontal]) { words.frame(maxWidth: .infinity, alignment: .topLeading) }.defaultScrollAnchor(.bottomLeading)
        }
      }
      .frame(height: 480)
      .background(Color(nsColor: .textBackgroundColor), in: .rect(cornerRadius: 8)).overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(.separator) }
    } buttons: {
      Button("Copy") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
      }
      Button("Done", action: close).keyboardShortcut(.defaultAction)
    }
  }
}

struct SubagentSheet: View {
  let conversation: Conversation
  let actions: SessionActions
  let close: () -> Void
  var body: some View {
    let agent = conversation.subagent
    SheetFrame(title: agent?.description ?? agent?.type ?? "Subagent", detail: [agent?.type, agent?.state.rawValue].compactMap { $0 }.joined(separator: " · "), width: 860) {
      Host(conversation: conversation, actions: actions).frame(height: 540)
        .background(Color(nsColor: .textBackgroundColor), in: .rect(cornerRadius: 8)).overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(.separator) }
    } buttons: { Button("Done", action: close).keyboardShortcut(.defaultAction) }
  }
  private struct Host: NSViewControllerRepresentable {
    let conversation: Conversation
    let actions: SessionActions
    func makeNSViewController(context: Context) -> ConversationController {
      ConversationController(conversation: conversation, actions: actions, open: { _ in }, rewind: { _ in })
    }
    func updateNSViewController(_ controller: ConversationController, context: Context) {}
  }
}

/// Conversations that run outside StitchMux and can be brought in.
struct ExternalSheet: View {
  let fleet: FleetStore
  let close: () -> Void
  let adopted: (String) -> Void
  @State private var threads: [ExternalThread]?
  @State private var omitted: Int64 = 0
  @State private var filter = ""
  @State private var selection: String?
  @State private var history: API.ControlExternalHistoryOutput?
  @State private var busy = false
  @State private var failure: String?

  private var shown: [ExternalThread] {
    let words = filter.lowercased().split(separator: " ")
    return (threads ?? []).filter { thread in
      let text = [thread.title, thread.dir, thread.provider.rawValue, thread.threadId].compactMap { $0 }.joined(separator: " ").lowercased()
      return words.allSatisfy { text.contains($0) }
    }
  }
  private var chosen: ExternalThread? { threads?.first { $0.id == selection } }

  var body: some View {
    SheetFrame(title: "Take Over a Conversation", detail: "Conversations started outside StitchMux on this Mac.", width: 860) {
      TextField("Filter by title, folder or agent", text: $filter)
      HSplitView {
        List(shown, selection: $selection) { thread in
          HStack(spacing: 8) {
            AgentIcon(name: thread.provider.rawValue, size: 16)
            VStack(alignment: .leading, spacing: 1) {
              Text(thread.title?.firstLine(limit: 120) ?? thread.threadId).lineLimit(1)
              Text([thread.dir.map(shortPath), Time.date(thread.updatedAt).map { Time.stamp($0) }].compactMap { $0 }.joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
          }
        }
        .frame(minWidth: 300)
        .overlay { if threads == nil, failure == nil { ProgressView() } else if shown.isEmpty { Text("Nothing found").foregroundStyle(.secondary) } }
        preview.frame(minWidth: 340, maxWidth: .infinity, maxHeight: .infinity)
      }
      .frame(height: 420)
      if omitted > 0 { Text("\(Amount.count(omitted, "older conversation")) not listed.").font(.callout).foregroundStyle(.secondary) }
      if let failure { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
    } buttons: {
      if busy { ProgressView().controlSize(.small) }
      Button("Cancel", role: .cancel, action: close).keyboardShortcut(.cancelAction)
      if let can = chosen?.capabilities {
        if can.fork { Button("Fork a Copy") { adopt(.fork) }.disabled(busy) }
        if can.terminateAndAdopt { Button("End It There and Take Over") { adopt(.takeover) }.disabled(busy) }
        Button("Take Over") { adopt(.cold) }.keyboardShortcut(.defaultAction).disabled(busy || !can.attemptAdopt)
      }
    }
    .task {
      do {
        let found = try await fleet.control.externalThreads()
        (threads, omitted) = (found.sessions, found.omitted)
      } catch { failure = Trouble.text(error) }
    }
    .task(id: selection) {
      history = nil
      guard let chosen else { return }
      history = try? await fleet.control.externalHistory(chosen)
    }
  }

  @ViewBuilder private var preview: some View {
    if let chosen {
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if !chosen.capabilities.attemptAdopt, !chosen.capabilities.reasons.isEmpty {
            Label(chosen.capabilities.reasons.joined(separator: "\n"), systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
          }
          ForEach(history?.entries ?? []) { entry in
            VStack(alignment: .leading, spacing: 2) {
              Text(entry.role.rawValue.capitalized).font(.caption.weight(.semibold)).foregroundStyle(entry.role == .user ? Color(nsColor: Palette.accent) : .secondary)
              Text(entry.text).textSelection(.enabled).lineLimit(14)
            }
          }
          if let history, history.entries.isEmpty { Text("Its history cannot be read: \(history.outcome.rawValue)").foregroundStyle(.secondary) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
      }
    } else { Text("Choose a conversation").foregroundStyle(.secondary) }
  }

  private func adopt(_ mode: API.ControlExternalAdoptInputMode) {
    guard let chosen else { return }
    busy = true
    failure = nil
    Task {
      do {
        adopted(try await fleet.control.adopt(chosen, mode: mode).address)
        close()
      } catch { failure = Trouble.text(error) }
      busy = false
    }
  }
}
