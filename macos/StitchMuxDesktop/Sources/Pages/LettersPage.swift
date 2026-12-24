import SwiftUI

/// Who writes to whom in the fleet, and beside it what two of them wrote to each other.
struct LettersPage: View {
  let fleet: FleetStore
  let open: (Place) -> Void
  @ViewState private var log: LetterLog
  @ViewState private var filter = ""
  @ViewState private var chosen: Pair?

  init(fleet: FleetStore, open: @escaping (Place) -> Void) {
    self.fleet = fleet
    self.open = open
    _log = State(initialValue: LetterLog(control: fleet.control))
  }

  var body: some View {
    let threads = log.lines.threads(matching: filter)
    let pair = chosen ?? threads.first?.id
    HSplitView {
      VStack(spacing: 0) {
        TextField("Filter by session, task or words", text: $filter).textFieldStyle(.roundedBorder)
        .padding(.horizontal, 12).padding(.vertical, 10)
        Divider()
        list(threads, pair)
      }
      .frame(minWidth: 270, idealWidth: 340, maxWidth: 460)
      Group {
        if let pair { CorrespondenceView(pair: pair, log: log, fleet: fleet, open: open).id(pair) } else { Color.clear }
      }
      .frame(minWidth: 380, maxWidth: .infinity, maxHeight: .infinity)
    }
    .task { await log.follow() }
  }

  private func list(_ threads: [LetterThread], _ pair: Pair?) -> some View {
    List(selection: Binding { pair } set: { chosen = $0 ?? chosen }) {
      ForEach(threads) { ThreadRow(thread: $0, fleet: fleet).tag($0.id).listRowSeparator(.visible) }
      if !log.lines.isEmpty, !log.reachedStart {
        // Seen again at another length of the log, it asks for the page before.
        HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.padding(.vertical, 8).listRowSeparator(.hidden)
          .task(id: [log.hasFleet ? 1 : 0, log.lines.count]) { await log.older() }
      }
    }
    .listStyle(.inset)
    .overlay {
      if !log.loaded { ProgressView() } else if log.lines.isEmpty {
        if let failure = log.failure { ContentUnavailableView("Letters could not be read", systemImage: "envelope", description: Text(failure)) }
        else { ContentUnavailableView("No letters yet", systemImage: "envelope") }
      } else if threads.isEmpty, log.reachedStart { ContentUnavailableView.search(text: filter) }
    }
  }
}

/// A correspondence in the list: who wrote last and to whom, on what task and in what words.
private struct ThreadRow: View {
  let thread: LetterThread
  let fleet: FleetStore

  var body: some View {
    let line = thread.last
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 6) {
        PartyLine(party: Party(line.from, raw: line.letter.from, fleet: fleet), here: fleet.local).fontWeight(.medium)
        Spacer(minLength: 6)
        if let date = line.date { Text(Time.stamp(date)).font(.caption.monospacedDigit()).foregroundStyle(.tertiary).lineLimit(1).layoutPriority(1) }
      }
      HStack(spacing: 6) {
        Image(systemName: "arrow.turn.down.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary).frame(width: 15)
        PartyLine(party: Party(line.to, raw: line.letter.to, fleet: fleet), here: fleet.local)
        Spacer(minLength: 6)
        if thread.count > 1 { Text(thread.count.formatted()).font(.caption2.monospacedDigit()).foregroundStyle(.secondary).padding(.horizontal, 6).padding(.vertical, 1).background(.quaternary, in: .capsule).help("Letters loaded") }
      }
      if line.failure != nil { Label("Not sent", systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange) }
      else if let fate = line.fate { Label(fate.prefix(1).uppercased() + fate.dropFirst(), systemImage: "arrow.uturn.backward").font(.caption).foregroundStyle(.secondary) }
      if let task = line.letter.task { Label(task, systemImage: "tag").font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
      Text(line.letter.body.firstLine(limit: 300) ?? "").font(.callout).foregroundStyle(.secondary).lineLimit(2)
    }
    .padding(.vertical, 5).contentShape(.rect)
  }
}

/// Everything two sessions wrote to each other, oldest at the top.
private struct CorrespondenceView: View {
  let log: LetterLog
  let fleet: FleetStore
  let open: (Place) -> Void
  @ViewState private var letters: Correspondence

  init(pair: Pair, log: LetterLog, fleet: FleetStore, open: @escaping (Place) -> Void) {
    (self.log, self.fleet, self.open) = (log, fleet, open)
    _letters = State(initialValue: Correspondence(pair: pair, fleet: fleet))
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        party(letters.pair.one)
        Image(systemName: "arrow.left.arrow.right").font(.caption).foregroundStyle(.tertiary)
        party(letters.pair.other)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 16).frame(height: 42)
      Divider()
      Host(letters: letters).overlay { if letters.entries.isEmpty { ProgressView() } }
    }
    .onChange(of: log.lines, initial: true) { letters.take(log.lines) }
    .task { await letters.open() }
  }
  @ViewBuilder private func party(_ address: String) -> some View {
    let party = Party(address, raw: letters.raw(address), fleet: fleet)
    if party.session == nil { PartyLine(party: party, here: fleet.local, size: 18) } else {
      Button { open(.session(address)) } label: { PartyLine(party: party, here: fleet.local, size: 18).fontWeight(.medium).contentShape(.rect) }
        .buttonStyle(.plain).help("Open \(address)")
    }
  }

  private struct Host: NSViewControllerRepresentable {
    let letters: Correspondence
    func makeNSViewController(context: Context) -> ConversationTable {
      ConversationTable(conversation: letters, open: { _ in }, rewind: { _ in })
    }
    func updateNSViewController(_ controller: ConversationTable, context: Context) {}
  }
}
