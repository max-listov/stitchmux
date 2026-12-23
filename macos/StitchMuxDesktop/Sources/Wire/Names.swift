import Foundation

/// The contract's types under the names this app writes down. `StitchClient.swift` is generated from
/// the daemon's own schemas when the app is built (`scripts/desktop/client.ts`).
typealias Peer = API.Peer
typealias Machine = API.Machine
typealias SessionRow = API.SessionRow
typealias PlanLimits = API.PlanLimits
typealias PlanWindow = API.PlanWindow
typealias Account = API.Account
typealias ControlSnapshot = API.ControlSnapshot
typealias ControlRow = API.ControlRow
typealias Turn = API.Turn
typealias Capabilities = API.Capabilities
typealias Hold = API.Hold
typealias Selection = API.Selection
typealias TurnOptions = API.TurnOptions
typealias Transcript = API.Transcript
typealias Message = API.Message
typealias ChangedFile = API.ChangedFile
typealias NativeSnapshot = API.NativeSnapshot
typealias ContentRecord = API.ContentRecord
typealias ToolObservation = API.ToolObservation
typealias PendingRequest = API.PendingRequest
typealias PendingQuestion = API.PendingQuestion
typealias PendingMessage = API.PendingMessage
typealias TerminalPrompt = API.TerminalPrompt
typealias TerminalMenu = API.TerminalMenu
typealias CatalogModel = API.CatalogModel
typealias AgentCommand = API.AgentCommand
typealias ToolServer = API.ToolServer
typealias AttachmentReference = API.AttachmentReference
typealias ExternalThread = API.ExternalThread
typealias Letter = API.Letter
typealias UsageBucket = API.UsageBucket
typealias UsagePace = API.UsagePace
typealias UsageSummary = API.ControlUsageSummaryOutput
typealias Doctor = API.Doctor
typealias Profile = API.Profile
typealias Grant = API.Grant
typealias GrantRequest = API.GrantRequest

extension Peer {
  var address: String { "\(machine):\(session)" }
}

extension API.AccountProfile {
  var place: String { "\(machine) · \(name ?? profile)" }
}
extension Profile: Identifiable {
  public var id: String { "\(agent.rawValue)/\(name)" }
  var title: String { label ?? name }
}
extension Account: Identifiable {}
extension PendingRequest: Identifiable { public var id: String { requestId } }
extension PendingQuestion: Identifiable {}
extension PendingMessage: Identifiable { public var id: String { messageId } }
extension CatalogModel: Identifiable {}
extension AgentCommand: Identifiable { public var id: String { name } }
extension ToolServer: Identifiable { public var id: String { name } }
extension ExternalThread: Identifiable { public var id: String { key } }
extension API.ExternalEntry: Identifiable {}
extension API.Runtime: Identifiable { public var id: String { "\(runtime.rawValue)/\(mode.rawValue)" } }
extension API.DoctorProvider: Identifiable { public var id: String { provider.rawValue } }
extension Grant: Identifiable { public var id: String { grantId } }
extension GrantRequest: Identifiable { public var id: String { requestId } }

/// A plan window of a session's account and of the fleet's list of accounts.
protocol LimitWindow {
  var key: String { get }
  var label: String? { get }
  var percent: Double { get }
  var windowMinutes: Int64? { get }
  var resetsAt: String? { get }
  var scope: String? { get }
}
extension PlanWindow: LimitWindow {}
extension API.AccountWindow: LimitWindow {}
extension LimitWindow {
  /// What a person calls it: "5 hours", "7 days · Opus", or the name the provider gave. The length is
  /// said only when the provider says it, in a number or in the window's own name.
  var title: String {
    let minutes = windowMinutes ?? (key.hasPrefix("five_hour") ? 300 : key.hasPrefix("seven_day") ? 10_080 : nil)
    let length = minutes.map { minutes in
      minutes % 1440 == 0 ? Amount.count(minutes / 1440, "day") : minutes % 60 == 0 ? Amount.count(minutes / 60, "hour") : "\(minutes) min"
    }
    let named = [length, scope ?? (length == nil ? label : nil)].compactMap { $0 }
    return named.isEmpty ? key.replacing("_", with: " ") : named.joined(separator: " · ")
  }
  /// Past its own reset the number says nothing about the interval that runs now.
  func isOver(at now: Date = .now) -> Bool { Time.date(resetsAt).map { $0 <= now } ?? false }
}

extension Sequence where Element: LimitWindow {
  /// The window that ends the work on this plan first. Some windows count one family of models only,
  /// and a family that has run out leaves the others: the plan is as full as its freest family.
  var tightest: Element? {
    let families = Dictionary(grouping: self) { $0.scope ?? "" }
    func fullest(_ windows: [Element]) -> Element? { windows.max { $0.percent < $1.percent } }
    if let all = families[""] { return fullest(all) }
    return families.values.compactMap(fullest).min { ($0.percent, $0.key) < ($1.percent, $1.key) }
  }
}

/// Each runtime has options of its own; the app reads and changes the ones they share.
extension TurnOptions {
  var model: API.Model? {
    switch self {
    case .claude(let options): options.model
    case .codex(let options): options.model
    case .opencode(let options): options.model
    case .antigravity(let options): options.model
    case .custom(let options): options.model
    case .unrecognized: nil
    }
  }
  var effort: String? {
    get {
      switch self {
      case .claude(let options): options.effort
      case .codex(let options): options.effort
      case .antigravity(let options): options.effort
      case .opencode, .custom, .unrecognized: nil
      }
    }
    set {
      switch self {
      case .claude(var options): options.effort = newValue; self = .claude(options)
      case .codex(var options): options.effort = newValue; self = .codex(options)
      case .antigravity(var options): options.effort = newValue; self = .antigravity(options)
      case .opencode, .custom, .unrecognized: break
      }
    }
  }
  var variant: String? {
    get { if case .opencode(let options) = self { options.variant } else { nil } }
    set {
      guard case .opencode(var options) = self else { return }
      options.variant = newValue
      self = .opencode(options)
    }
  }
  /// Another model starts from its own defaults: an effort or a variant of the old one may not exist.
  mutating func choose(_ model: API.Model) {
    (effort, variant) = (nil, nil)
    switch self {
    case .claude(var options): options.model = model; self = .claude(options)
    case .codex(var options): options.model = model; self = .codex(options)
    case .opencode(var options): options.model = model; self = .opencode(options)
    case .antigravity(var options): options.model = model; self = .antigravity(options)
    case .custom(var options): options.model = model; self = .custom(options)
    case .unrecognized: break
    }
  }
}

/// Where a sign-in stands, whichever way the vendor does it.
struct SignIn: Equatable {
  var page: URL?
  /// Shown by the app, typed at the vendor's page.
  var userCode: String?
  /// Set when the vendor's page shows a code that is typed here.
  var flow: String?
  var command: [String]?
  var email: String?
  var detail: String?
  var isDone = false

  init(_ answer: API.HostProfileAuthStartOutput) {
    switch answer {
    case .alreadyAuthenticated(let answer): (email, isDone) = (answer.email, true)
    case .browserOpened(let answer): (page, detail) = (answer.verificationUrl.flatMap(URL.init), answer.detail)
    case .deviceCode(let answer): (page, userCode, detail) = (URL(string: answer.verificationUrl), answer.userCode, answer.detail)
    case .codeEntry(let answer): (page, flow, detail) = (URL(string: answer.authorizationUrl), answer.flowId, answer.detail)
    case .externalCommandRequired(let answer):
      (page, command, detail) = (answer.verificationUrl.flatMap(URL.init), answer.command, answer.reason)
    case .unsupported(let answer): detail = answer.reason
    case .unrecognized: detail = "This StitchMux signs in in a way the app does not know. Update the app."
    }
  }
}
