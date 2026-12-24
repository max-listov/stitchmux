import SwiftUI

/// What still runs for a session outside its turn: named runs with how far they are, and what the
/// agent left in the background. Without it a session that waits for its tests looks finished.
struct OngoingStrip: View {
  let work: API.OngoingWork
  /// How tall the steps of one line may grow: the composer under them must stay in sight.
  var room: CGFloat = .infinity
  @ViewState private var isOpen = false
  @ViewState private var opened: Set<String> = []
  private static let few = 3

  var body: some View {
    let lines = work.lines
    if !lines.isEmpty {
      let shown = isOpen || lines.count <= Self.few + 1 ? lines.count : Self.few
      TimelineView(.periodic(from: .now, by: 1)) { context in
        VStack(alignment: .leading, spacing: 0) {
          ForEach(lines.prefix(shown)) { line in
            LineRow(line: line, now: context.date, room: max(120, room * 0.4), isOpen: opened.contains(line.id)) {
              if opened.remove(line.id) == nil { opened.insert(line.id) }
            }
          }
          if lines.count > Self.few + 1 {
            Button(isOpen ? "Show fewer" : "\(lines.count - shown) more") { isOpen.toggle() }
              .buttonStyle(.plain).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
              .padding(.leading, 32).frame(height: 24)
          }
          if let unknown = work.unknown {
            Text(unknown).font(.system(size: 11)).foregroundStyle(.tertiary)
              .padding(.leading, 32).frame(height: 22)
          }
        }
      }
      .padding(.vertical, 4)
      .frame(maxWidth: .infinity, alignment: .leading)
      .floating(radius: 12)
    }
  }
}

/// One thing that goes on: a named run, work left in the background, or that work with the run inside it.
struct OngoingLine: Identifiable {
  let id: String
  var run: API.SessionRun?
  var work: API.BackgroundWork?
  /// A line opens when there is more to it than the line itself says.
  var opens: Bool { run?.steps?.isEmpty == false || work?.command != nil }
  var title: String { work?.title ?? run.map { $0.isRelease ? "Release \($0.label)" : $0.label } ?? "" }
}

extension API.OngoingWork {
  /// What is not known is said beside what is, so that a short list is not taken for a whole one.
  var unknown: String? {
    if runs == nil { return "How far named runs are could not be read" }
    if releases == nil { return "Whether a release goes on could not be read" }
    return background == nil ? "What else runs in the background is not known" : nil
  }
  var lines: [OngoingLine] {
    let (runs, background) = (measured, background ?? [])
    let known = Set(background.map(\.id))
    return runs.filter { !known.contains($0.workId ?? "") }.map { OngoingLine(id: $0.id, run: $0) }
      + background.map { work in OngoingLine(id: work.id, run: runs.first { $0.workId == work.id }, work: work) }
  }
}

/// A run measures itself: its bar, the step it is at, and when it should end. The rest has a clock only.
/// Opened, it says all of it: the whole title, every step of the plan and the command.
private struct LineRow: View {
  let line: OngoingLine
  let now: Date
  let room: CGFloat
  let isOpen: Bool
  let toggle: () -> Void
  private var run: API.SessionRun? { line.run }

  var body: some View {
    if line.opens {
      Button(action: toggle) { (isOpen ? AnyView(whole) : AnyView(short)).contentShape(.rect) }
        .buttonStyle(.plain)
        .accessibilityValue(isOpen ? "Open" : "Closed")
      if isOpen { LineDetails(line: line, now: now, room: room) }
    } else {
      short
    }
  }
  /// In a narrow pane the name stays whole: the bar gives way first, then the estimate.
  private var short: some View {
    ViewThatFits(in: .horizontal) {
      row(bar: true, estimate: true)
      row(bar: false, estimate: true)
      row(bar: false, estimate: false)
    }
    .help([run?.project, run?.label, run?.step].compactMap { $0 }.joined(separator: "\n"))
  }
  private func row(bar: Bool, estimate: Bool) -> some View {
    OngoingRow(title: line.title, detail: detail, state: run?.state ?? .running, since: since, now: now, isOpen: line.opens ? false : nil) {
      if bar, let share = run?.share { ProgressBar(share: share).frame(width: 90) }
      if let figures = run?.figures(now: now, estimate: estimate), !figures.isEmpty { FiguresText(run: run, text: figures) }
    }
  }
  private var whole: some View {
    VStack(alignment: .leading, spacing: 0) {
      OngoingRow(title: line.title, detail: nil, state: run?.state ?? .running, since: since, now: now, isOpen: true) {}
      if let figures = run?.figures(now: now), !figures.isEmpty {
        HStack(spacing: 8) {
          if let share = run?.share { ProgressBar(share: share) }
          FiguresText(run: run, text: figures)
        }
        .font(.system(size: 11).monospacedDigit()).padding(.leading, 32).padding(.trailing, 12).frame(height: 20)
      }
    }
  }
  private var detail: String? {
    if let run { return run.state == .failed ? nil : run.step }
    return line.work?.command == line.title ? nil : line.work?.command?.firstLine()
  }
  /// How long it goes on, or how long ago it failed.
  /// Nobody saw when a release without its publisher stopped.
  private var since: Date? {
    if run?.state == .failed { return Time.date(run?.finishedAt) }
    return Time.date(line.work?.startedAt ?? run?.startedAt)
  }
}

private struct FiguresText: View {
  let run: API.SessionRun?
  let text: String
  var body: some View {
    Text(text).fixedSize().foregroundStyle(run?.state == .failed ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
  }
}

/// The steps of the plan, scrolled to the one it is at, and the command that runs.
private struct LineDetails: View {
  let line: OngoingLine
  let now: Date
  let room: CGFloat
  @ViewState private var height: CGFloat = 0

  var body: some View {
    let steps = line.run?.steps ?? []
    ScrollViewReader { reader in
      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(steps.indices, id: \.self) { PlanStepRow(step: steps[$0], now: now).id($0) }
          if let hidden = line.run?.totalSteps.map({ Int($0) - steps.count }), !steps.isEmpty, hidden > 0 {
            Text("\(hidden) more steps").foregroundStyle(.tertiary).padding(.leading, 20).frame(height: 20)
          }
          if let command = line.work?.command {
            Text(command).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
              .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
              .padding(.top, steps.isEmpty ? 0 : 6)
          }
        }
        .font(.system(size: 11.5))
        // The margin is inside, so the scroll bar stands beside the times and not over them.
        .padding(.trailing, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self, of: \.size.height) { height = $0 }
      }
      .scrollBounceBehavior(.basedOnSize).frame(height: min(height, room))
      .onAppear {
        if let at = steps.firstIndex(where: { $0.state == .running || $0.state == .failed }) { reader.scrollTo(at, anchor: .center) }
      }
    }
    .padding(.leading, 32).padding(.top, 2).padding(.bottom, 8)
  }
}

private struct PlanStepRow: View {
  let step: API.RunStep
  let now: Date
  var body: some View {
    HStack(spacing: 8) {
      Group {
        switch step.state {
        case .passed: Image(systemName: "checkmark").foregroundStyle(.green)
        case .running: ActivityDots()
        case .failed: Image(systemName: "xmark").foregroundStyle(.red)
        case .skipped, .unrecorded: Image(systemName: "minus").foregroundStyle(.tertiary)
        default: Image(systemName: "circle").font(.system(size: 7)).foregroundStyle(.tertiary)
        }
      }
      .font(.system(size: 9, weight: .bold)).frame(width: 12, height: 12)
      Text(step.name).lineLimit(1).truncationMode(.middle)
        .foregroundStyle(step.state == .running || step.state == .failed ? AnyShapeStyle(.primary) : step.state == .passed ? AnyShapeStyle(.secondary) : AnyShapeStyle(.tertiary))
      Spacer(minLength: 8)
      if let took { Text(took).monospacedDigit().foregroundStyle(.tertiary) }
    }
    .frame(height: 20)
    .accessibilityElement(children: .combine).accessibilityValue(step.state.rawValue)
  }
  private var took: String? {
    if step.state == .skipped { return "skipped" }
    if step.state == .unrecorded { return "not recorded" }
    guard let started = Time.date(step.startedAt) else { return nil }
    guard let ended = Time.date(step.finishedAt) ?? (step.state == .running ? now : nil) else { return nil }
    return Time.running(ended.timeIntervalSince(started))
  }
}

extension API.SessionRun {
  /// `11/15 · 95% · ~15s left`. The end is an estimate, so a late run says nothing of it.
  func figures(now: Date, estimate: Bool = true) -> String {
    if state == .waiting {
      guard let place else { return "Waits for a place" }
      return estimate ? "Waits for a place, no. \(Int(place)) in line" : "No. \(Int(place)) in line"
    }
    if state == .failed { return "Failed" + (step.map { " at \($0)" } ?? "") }
    let left = Time.date(expectedAt).map { $0.timeIntervalSince(now) } ?? 0
    return [stage, percent.map { "\(Int($0))%" },
            estimate && left >= 1 ? "~\(left < 60 ? Time.running(left) : Time.span(left)) left" : nil]
      .compactMap { $0 }.joined(separator: " · ")
  }
}

private struct OngoingRow<Figures: View>: View {
  let title: String
  let detail: String?
  let state: API.SessionRunState
  let since: Date?
  let now: Date
  /// Null when there is nothing to open.
  let isOpen: Bool?
  @ViewBuilder let figures: () -> Figures

  var body: some View {
    HStack(spacing: 8) {
      Group {
        switch state {
        case .waiting: Image(systemName: "hourglass").foregroundStyle(.secondary)
        case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
        default: ActivityDots()
        }
      }
      .font(.system(size: 11)).frame(width: 12, height: 12)
      Text(title).font(.system(size: 12.5, weight: .medium)).lineLimit(isOpen == true ? nil : 1).truncationMode(.tail)
        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true).layoutPriority(1)
      if let detail { Text(detail).font(.system(size: 11, design: .monospaced)).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.tail)
        // It takes what is left, so its length says nothing of whether the row fits.
        .frame(minWidth: 0, idealWidth: 0, alignment: .leading) }
      Spacer(minLength: 8)
      HStack(spacing: 8) {
        figures()
        if let since { Text(state == .failed ? ago(since) : Time.running(now.timeIntervalSince(since))).foregroundStyle(.tertiary).fixedSize() }
        if let isOpen { Image(systemName: isOpen ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary).frame(width: 9) }
      }
      .font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary).layoutPriority(2)
    }
    .padding(.horizontal, 12).padding(.vertical, 4).frame(minHeight: 26)
    .accessibilityElement(children: .combine)
  }
  private func ago(_ date: Date) -> String {
    let seconds = now.timeIntervalSince(date)
    return seconds < 60 ? "just now" : "\(Time.span(seconds)) ago"
  }
}

struct ProgressBar: View {
  let share: Double
  /// As wide as its place allows.
  var body: some View {
    Capsule().fill(.quaternary)
      .overlay {
        GeometryReader { place in
          Capsule().fill(Color(nsColor: Palette.accent)).frame(width: place.size.width * min(1, max(0.03, share)))
            .animation(.easeOut(duration: 0.4), value: share)
        }
      }
      .frame(height: 5)
      .accessibilityHidden(true)
  }
}
