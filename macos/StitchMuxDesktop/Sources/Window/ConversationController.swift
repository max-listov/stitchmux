import AppKit
import Observation
import SwiftUI

/// One open conversation: the messages and, under them, everything one can answer with.
@MainActor
final class ConversationController: NSViewController {
  let conversation: Conversation
  private let table: ConversationTable
  private let actions: SessionActions

  init(conversation: Conversation, actions: SessionActions, open: @escaping (API.MessageSubagent) -> Void, rewind: @escaping (String) -> Void) {
    self.conversation = conversation
    self.actions = actions
    table = ConversationTable(conversation: conversation, open: open, rewind: rewind)
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { nil }

  private var footerHeight: NSLayoutConstraint?

  override func loadView() {
    let root = NSView(frame: NSRect(x: 0, y: 0, width: 700, height: 500))
    addChild(table)
    let messages = table.view
    messages.translatesAutoresizingMaskIntoConstraints = false
    root.addSubview(messages)
    // It lies over the messages, and a hosting view that showed something once keeps taking the clicks.
    let empty = PassiveHost(rootView: ConversationEmpty(conversation: conversation))
    empty.sizingOptions = []
    empty.translatesAutoresizingMaskIntoConstraints = false
    root.addSubview(empty)
    var constraints = [
      messages.topAnchor.constraint(equalTo: root.topAnchor),
      messages.leadingAnchor.constraint(equalTo: root.leadingAnchor), messages.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      empty.leadingAnchor.constraint(equalTo: root.leadingAnchor), empty.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      empty.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor), messages.bottomAnchor.constraint(equalTo: root.bottomAnchor),
    ]
    if conversation.subagent == nil {
      // Its height depends on the width it gets, which the size a hosting view reports by itself ignores.
      let footer = FooterHost(rootView: FooterRoom(room: room) { [conversation, actions] in ConversationFooter(conversation: conversation, actions: actions, room: $0) }
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self, of: \.size.height) { [weak self] in self?.cover($0) }
        .frame(maxHeight: .infinity, alignment: .bottom))
      footer.under = table
      footer.sizingOptions = []
      footer.safeAreaRegions = []
      footer.translatesAutoresizingMaskIntoConstraints = false
      root.addSubview(footer)
      let height = footer.heightAnchor.constraint(equalToConstant: 96)
      footerHeight = height
      constraints += [
        height,
        empty.bottomAnchor.constraint(equalTo: footer.topAnchor), footer.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        footer.leadingAnchor.constraint(equalTo: root.leadingAnchor), footer.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      ]
    } else { constraints.append(empty.bottomAnchor.constraint(equalTo: root.bottomAnchor)) }
    NSLayoutConstraint.activate(constraints)
    view = root
  }

  private func cover(_ height: CGFloat) {
    footerHeight?.constant = height
    table.covered = height
  }

  private let room = Room()
  override func viewDidLayout() {
    super.viewDidLayout()
    let next = max(90, (view.bounds.height - view.safeAreaInsets.top - 150).rounded())
    // Later, not now: a new height asks for a layout of its own, and AppKit refuses one inside this one.
    if room.height != next { DispatchQueue.main.async { [room] in if room.height != next { room.height = next } } }
  }

  override func viewDidAppear() {
    super.viewDidAppear()
    conversation.open()
  }
  override func viewWillDisappear() {
    super.viewWillDisappear()
    conversation.close()
  }

  func find(_ words: String, backwards: Bool) -> Bool { table.find(words, backwards: backwards) }

  /// The keyboard is one: of two conversations that wish for it the later one gets it.
  private static var wish: Task<Void, Never>?
  func focusComposer() {
    func field(_ view: NSView) -> ComposerField? {
      (view as? ComposerField) ?? view.subviews.lazy.compactMap(field).first
    }
    // The composer is made with the first layout, which on a busy Mac comes later than the wish.
    // Whoever took the keyboard meanwhile keeps it.
    let holder = view.window?.firstResponder
    Self.wish?.cancel()
    Self.wish = Task { [weak self] in
      for _ in 0..<40 {
        guard !Task.isCancelled, let self, isViewLoaded, holder == nil || view.window?.firstResponder === holder else { return }
        if let window = view.window, let field = field(view) {
          window.makeFirstResponder(field)
          return
        }
        try? await Task.sleep(for: .milliseconds(25))
      }
    }
  }
}

/// It lies over the messages, so what it does not scroll itself scrolls them.
private final class FooterHost<Content: View>: NSHostingView<Content> {
  weak var under: ConversationTable?
  override func scrollWheel(with event: NSEvent) { under?.scrollWheel(under: event) }
}

/// How much of the pane the questions of an agent may take.
@MainActor @Observable
private final class Room { var height: CGFloat = 400 }
private struct FooterRoom<Content: View>: View {
  let room: Room
  @ViewBuilder let content: (CGFloat) -> Content
  var body: some View { content(room.height) }
}

struct ConversationEmpty: View {
  let conversation: Conversation
  var body: some View {
    Group {
      if !conversation.loaded { ConversationSkeleton() } else if conversation.entries.isEmpty {
        if let failure = conversation.failure {
          ContentUnavailableView(failure == "no messages yet" ? "Nothing to show yet" : "The conversation cannot be read", systemImage: "bubble.left.and.bubble.right", description: Text(failure.prefix(1).uppercased() + failure.dropFirst()))
        } else {
          ContentUnavailableView("No messages yet", systemImage: "bubble.left.and.bubble.right", description: Text("Write the first one below."))
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}
