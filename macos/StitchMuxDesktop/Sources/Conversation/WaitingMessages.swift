import SwiftUI

/// The messages a session has not been given yet: how many, from whom, until when, and at a click their words.
struct WaitingMessages: View {
  let fleet: FleetStore
  let hold: API.Hold
  let pending: [PendingMessage]
  @ViewState private var isOpen = false

  var body: some View {
    Button { isOpen.toggle() } label: {
      HStack(spacing: 7) {
        Image(systemName: "tray.full")
        Text(Self.title(pending.count, hold)).lineLimit(1).layoutPriority(1)
        Text(Self.senders(pending)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
        Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(.tertiary)
      }
      .font(.callout).foregroundStyle(Self.needsPerson(hold.kind) ? Color.orange : .primary).contentShape(.rect)
    }
    .buttonStyle(.plain).help("Read what waits")
    .popover(isPresented: $isOpen, arrowEdge: .top) { list }
  }

  private var list: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        ForEach(pending) { item in
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              PartyLine(party: Party(Framing.shortSender(item.from), raw: item.from, fleet: fleet), here: fleet.local).fontWeight(.medium)
              Spacer(minLength: 10)
              if let date = Time.date(item.ts) { Text(Time.stamp(date)).font(.caption.monospacedDigit()).foregroundStyle(.tertiary) }
            }
            if let task = item.task { Label(task, systemImage: "tag").font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            Text(item.body).font(.callout).lineLimit(12).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          }
          if item.id != pending.last?.id { Divider() }
        }
      }
      .padding(14)
    }
    .frame(width: 420).frame(maxHeight: 420).fixedSize(horizontal: false, vertical: true)
  }

  static func title(_ count: Int, _ hold: API.Hold) -> String {
    let what = count == 1 ? "1 message waits" : "\(count) messages wait"
    switch hold.kind {
    case .working: return "\(what) for the end of this turn"
    case .sleeping: return "\(what) until it is awake"
    case .menu: return "\(what) until its question is answered"
    case .queuedInput, .inputBusy, .humanTyping: return "\(what) until its terminal's input line is free"
    case .rateLimited: return "\(what) until the limit resets"
    default: return "\(what): \(hold.reason)"
    }
  }
  static func needsPerson(_ kind: API.HoldKind) -> Bool { [.menu, .queuedInput, .inputBusy].contains(kind) }
  static func senders(_ items: [PendingMessage]) -> String {
    var names: [String] = []
    for item in items {
      let short = Framing.shortSender(item.from)
      let name = short == "owner" ? "you" : String(short.split(separator: ":", maxSplits: 1).last ?? "")
      if !names.contains(name) { names.append(name) }
    }
    return "from " + names.joined(separator: ", ")
  }
}
