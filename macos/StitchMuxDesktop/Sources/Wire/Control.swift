import CryptoKit
import Foundation

/// What the app asks the daemon for. The calls themselves are generated from the contract; here is
/// what a person at this Mac adds to them: who asks, a new operation id, and steps that belong together.
struct Control: Sendable {
  let client: StitchClient

  /// The socket of this user's daemon. `STITCHMUX_DESKTOP_SOCKET` points the development app at its fixture.
  static let standard = Control(client: StitchClient(transport: StitchUnixSocketTransport(path:
    ProcessInfo.processInfo.environment["STITCHMUX_DESKTOP_SOCKET"]
      ?? NSHomeDirectory() + "/.local/state/stitchmux/control/api.sock")))

  private var api: API.ControlService { client.control }
  var host: API.HostService { client.host }

  static func operation() -> String { UUID().uuidString.lowercased() }
  /// A person at this Mac, the same origin the terminal client has.
  private static let origin = API.ControlTurnSteerInputAttributionOrigin(
    applicationId: "stitchmux-terminal", channelId: "attach", actor: .human)
  /// Starting, stopping and creating wait for a process.
  private static let slow: TimeInterval = 70

  // MARK: Reading the fleet

  func fleet() async throws -> API.FleetAnswer { try await api.fleetList() }
  func sessions() async throws -> ControlSnapshot { try await api.sessionList() }
  /// The state of one session, wherever it lives. This Mac's own sessions arrive in `watch`.
  func session(_ target: Peer) async throws -> ControlRow { try await api.sessionGet(input: .init(target: target)) }
  func identities() async throws -> [API.ControlIdentityListOutputSession] {
    try await api.identityList(input: .init(local: false)).sessions
  }
  func picture(_ address: String, digest: String) async throws -> Data? {
    // Another machine's picture makes the trip through its daemon.
    Data(base64Encoded: try await api.projectPicture(input: .init(address: address, sha256: digest), timeout: 35).base64)
  }
  func watch() -> AsyncThrowingStream<ControlSnapshot, any Error> { client.events.watch() }

  // MARK: Conversations

  /// The recent end of a conversation, then what is written to it, whatever machine it is on.
  func watchTranscript(_ target: Peer, agent: String? = nil) -> AsyncThrowingStream<API.TranscriptEvent, any Error> {
    client.events.watchTranscript(input: .init(target: target, tail: 200, textLimit: Int64(Self.textLimit), agent: agent), timeout: 35)
  }

  enum Window: Sendable { case tail(Int), before(Int, limit: Int) }
  private static let textLimit = 24_000

  func transcript(_ target: Peer, _ window: Window, agent: String? = nil) async throws -> Transcript {
    var input = API.ControlTranscriptReadInput(target: target)
    input.textLimit = Int64(Self.textLimit)
    input.agent = agent
    switch window {
    case .tail(let count): input.tail = Int64(count)
    case .before(let line, let limit): (input.before, input.limit) = (Int64(line), Int64(limit))
    }
    // Another machine's transcript makes the trip through its daemon.
    return try await api.transcriptRead(input: input, timeout: 35)
  }
  func watchNative(_ target: Peer) -> AsyncThrowingStream<NativeSnapshot, any Error> {
    client.events.watchNative(input: .init(target: target))
  }
  /// One reading of what `watchNative` streams, for a session of another machine: streams stay local.
  func readNative(_ target: Peer, after cursor: API.NativeCursor?) async throws -> NativeSnapshot {
    try await api.nativeRead(input: .init(target: target, cursor: cursor.map { $0 }))
  }
  func terminalPrompt(_ target: Peer) async throws -> TerminalPrompt { try await api.terminalPrompt(input: .init(target: target)) }
  func answerTerminal(_ target: Peer, observation: String, option: String) async throws {
    _ = try await api.terminalRespond(input: .init(target: target, observationId: observation, optionId: option))
  }

  // MARK: Writing to a session

  /// `now` asks a terminal session to take the message at once instead of after its turn.
  func send(_ target: Peer, registration: String?, text: String, images: [AttachmentReference],
            now: Bool = false) async throws -> API.ControlMessageSendOutput {
    // Nil says that nobody else authorised this: a person wrote it.
    try await api.messageSend(input: .init(
      target: target, communicationAuthorization: nil, messageId: Self.operation(), origin: Self.origin,
      registrationGeneration: registration, body: text, images: images, defer: !now))
  }
  func steer(_ target: Peer, registration: String, generation: String, turn: String, text: String,
             images: [AttachmentReference]) async throws {
    _ = try await api.turnSteer(input: .init(
      target: target, registrationGeneration: registration, operationId: Self.operation(), generation: generation,
      expectedTurnId: turn, attribution: .init(origin: Self.origin, communicationAuthorization: nil),
      body: text.isEmpty ? nil : text, images: images.isEmpty ? nil : images))
  }
  func type(_ target: Peer, text: String) async throws { _ = try await api.sessionKeys(input: .init(target: target, text: text)) }
  func interrupt(_ target: Peer, generation: String, turn: String) async throws {
    _ = try await api.turnInterrupt(input: .init(target: target, generation: generation, turnId: turn))
  }
  func respond(_ target: Peer, generation: String, request: PendingRequest, decision: API.Decision?,
               answers: [String: [String]]?) async throws -> API.State {
    try await api.nativeRespond(input: .init(
      target: target, operationId: Self.operation(), generation: generation, requestId: request.requestId,
      kind: request.kind, decision: decision.map { $0 }, answers: answers.map { $0 })).outcome
  }
  func pendingMessages(_ target: Peer) async throws -> [PendingMessage] {
    try await api.messagePending(input: .init(target: target)).items
  }
  func sendMessageNow(_ target: Peer, _ id: String) async throws -> API.ControlMessageNowOutputOutcome {
    try await api.messageNow(input: .init(target: target, messageId: id)).outcome
  }
  func cancelMessage(_ id: String) async throws -> API.ControlMessageCancelOutputOutcome {
    try await api.messageCancel(input: .init(messageId: id)).outcome
  }

  /// Uploads one picture in the parts the daemon accepts and returns what a message refers to it by.
  func attach(_ target: Peer, image: Data, mediaType: API.MediaType) async throws -> AttachmentReference {
    let id = Self.operation()
    let digest = SHA256.hash(data: image).map { String(format: "%02x", $0) }.joined()
    _ = try await api.attachmentBegin(input: .init(
      target: target, uploadId: id, mediaType: mediaType, totalBytes: Int64(image.count), digest: digest))
    do {
      for offset in stride(from: 0, to: image.count, by: Self.attachmentPart) {
        let part = image[offset..<min(offset + Self.attachmentPart, image.count)]
        _ = try await api.attachmentChunk(input: .init(
          target: target, uploadId: id, offset: Int64(offset), data: part.base64EncodedString()))
      }
      return try await api.attachmentFinalize(input: .init(target: target, uploadId: id))
    } catch {
      _ = try? await api.attachmentCancel(input: .init(target: target, uploadId: id))
      throw error
    }
  }
  /// The contract takes 32 KiB of base64 at a time.
  private static let attachmentPart = 24 * 1024

  // MARK: The life of a session

  func start(_ target: Peer) async throws { _ = try await api.sessionStart(input: .init(target: target), timeout: Self.slow) }
  func stop(_ target: Peer) async throws { _ = try await api.sessionStop(input: .init(target: target), timeout: Self.slow) }
  func restart(_ target: Peer) async throws { _ = try await api.sessionRestart(input: .init(target: target), timeout: Self.slow) }
  func remove(_ target: Peer) async throws { _ = try await api.sessionRemove(input: .init(target: target), timeout: Self.slow) }
  func archive(_ target: Peer) async throws { _ = try await api.sessionArchive(input: .init(target: target), timeout: Self.slow) }

  /// `force` overrides a pin and the minimum of awake sessions, never work in progress.
  func sleep(_ target: Peer, registration: String, force: Bool) async throws {
    let proof = try await api.sessionIdle(input: .init(target: target, registrationGeneration: registration))
    _ = try await api.sessionSleep(input: .init(
      target: target, registrationGeneration: registration, operationId: Self.operation(), revision: proof.revision,
      forcePolicy: force ? true : nil), timeout: Self.slow)
  }
  func wake(_ target: Peer, registration: String) async throws {
    _ = try await api.sessionWake(input: .init(
      target: target, registrationGeneration: registration, operationId: Self.operation()), timeout: Self.slow)
  }
  func sleepIdle(minutes: Int, dryRun: Bool) async throws -> [API.ControlSessionSleepIdleOutputReceipt] {
    try await api.sessionSleepIdle(input: .init(idleAfterMinutes: Int64(minutes), dryRun: dryRun), timeout: Self.slow).receipts
  }
  func pin(_ target: Peer, _ pinned: Bool) async throws { _ = try await api.sessionPin(input: .init(target: target, pinned: pinned)) }
  func chat(_ target: Peer, enabled: Bool) async throws { _ = try await api.sessionChat(input: .init(target: target, enabled: enabled)) }
  func rename(_ target: Peer, to name: String) async throws -> Peer {
    try await api.sessionRename(input: .init(target: target, newName: name), timeout: Self.slow).target
  }
  func create(runtime: API.Provider, mode: API.ControlSessionCreateInputMode?, name: String, workspace: String,
              profile: String?) async throws -> Peer {
    try await api.sessionCreate(input: .init(
      runtime: runtime, mode: mode, requestId: Self.operation(), name: name, workspace: workspace, profile: profile),
      timeout: Self.slow).target
  }
  func fork(_ target: Peer, registration: String, generation: String, name: String) async throws -> Peer {
    try await api.sessionFork(input: .init(
      target: target, registrationGeneration: registration, generation: generation, requestId: Self.operation(), name: name),
      timeout: Self.slow).target
  }

  // MARK: What a running session can be told

  func compact(_ target: Peer, registration: String, generation: String) async throws {
    _ = try await api.contextCompact(input: .init(
      target: target, registrationGeneration: registration, operationId: Self.operation(), generation: generation))
  }
  /// Every page of the catalogue: a menu that stops at the first one hides models without saying so.
  func models(_ target: Peer) async throws -> [CatalogModel] {
    var models: [CatalogModel] = []
    var cursor: String?
    repeat {
      let page = try await api.modelList(input: .init(target: target, cursor: cursor.map { $0 }), timeout: 35)
      models += page.data
      cursor = page.nextCursor
    } while cursor != nil
    return models
  }
  func selection(_ target: Peer, registration: String) async throws -> Selection {
    try await api.selectionRead(input: .init(target: target, registrationGeneration: registration)).current
  }
  func select(_ target: Peer, registration: String, revision: Int64, options: TurnOptions) async throws -> Selection {
    try await api.selectionUpdate(input: .init(
      target: target, registrationGeneration: registration, operationId: Self.operation(), expectedRevision: revision,
      options: options)).current
  }
  /// A session in a terminal is set for itself alone, between its turns. `model` is the name `models` gives.
  func setTerminalModel(_ target: Peer, model: String, effort: String?) async throws {
    _ = try await api.terminalModel(input: .init(target: target, model: model, effort: effort), timeout: 30)
  }
  func interruptTerminal(_ target: Peer) async throws { _ = try await api.terminalInterrupt(input: .init(target: target), timeout: 15) }
  func permission(_ target: Peer, registration: String) async throws -> API.ControlPermissionReadOutput {
    try await api.permissionRead(input: .init(target: target, registrationGeneration: registration))
  }
  func setPermission(_ target: Peer, registration: String, from: API.Mode, to mode: API.Mode) async throws -> API.ControlPermissionReadOutput {
    try await api.permissionUpdate(input: .init(
      target: target, registrationGeneration: registration, operationId: Self.operation(), expectedMode: from, mode: mode))
  }
  func commands(_ target: Peer) async throws -> [AgentCommand] { try await api.commandList(input: .init(target: target)).data }
  func run(_ target: Peer, command: String, arguments: String) async throws {
    _ = try await api.commandRun(input: .init(
      target: target, command: command, args: arguments.isEmpty ? nil : arguments, operationId: Self.operation()))
  }
  func toolServers(_ target: Peer) async throws -> [ToolServer] { try await api.mcpList(input: .init(target: target)).data }
  func toolServer(_ target: Peer, _ server: String, action: API.ControlMcpControlInputAction) async throws {
    _ = try await api.mcpControl(input: .init(target: target, server: server, action: action, operationId: Self.operation()))
  }
  func stopBackground(_ target: Peer, call id: String) async throws {
    _ = try await api.backgroundStop(input: .init(target: target, operationId: Self.operation(), callId: id))
  }
  func rewind(_ target: Peer, message: String, dryRun: Bool) async throws -> API.ControlSessionRewindOutputResult {
    try await api.sessionRewind(input: .init(target: target, messageId: message, dryRun: dryRun, operationId: Self.operation())).result
  }

  // MARK: Letters, search and usage

  /// The newest letters of the fleet, or those up to a moment; `between` narrows them to a pair.
  func letters(limit: Int, fleet: Bool = true, until: String? = nil, between: [String] = []) async throws -> API.ControlChatLogOutput {
    try await api.chatLog(input: .init(limit: Int64(limit), fleet: fleet, until: .some(until), between: between))
  }
  func watchLetters(since cursor: String?) -> AsyncThrowingStream<API.EventsWatchChatLogItem, any Error> {
    client.events.watchChatLog(input: .init(since: cursor.map { $0 }))
  }
  func sendLetter(to address: String, text: String, task: String?) async throws -> API.ControlLetterSendOutput {
    try await api.letterSend(input: .init(to: address, body: text, task: task.map { $0 }))
  }
  func search(_ query: API.SearchQuery) -> AsyncThrowingStream<API.SearchFrame, any Error> { client.events.search(input: query) }
  /// No machine asks this one; another answers through its own daemon. `upToNow` waits until what the
  /// agents wrote this moment is counted, where the answer otherwise is what was counted before.
  func usage(since: Date, hourly: Bool, machine: String? = nil, upToNow: Bool = false) async throws -> UsageSummary {
    try await api.usageSummary(input: .init(
      since: Time.iso(since), timezone: TimeZone.current.identifier, resolution: hourly ? .hour : .day, machine: machine, awaitRefresh: upToNow), timeout: 35)
  }
  /// The last hour of a machine, by the minute and by who spent it.
  func pace(machine: String? = nil) async throws -> UsagePace { try await api.usagePace(input: .init(machine: machine), timeout: 35) }
  /// What a subscription costs a month; nil goes back to the price of its plan.
  func setPrice(_ usd: Double?, of account: String) async throws {
    _ = try await host.accountPrice(input: .init(account: account, monthlyUsd: usd))
  }

  // MARK: The machine

  func profiles() async throws -> [Profile] { try await host.profileList().profiles }
  /// No label shows the account again.
  func rename(profile: String, to name: String, label: String?) async throws -> Profile {
    try await host.profileUpdate(input: .init(profile: profile, name: name, label: .some(label))).profile
  }
  func runtimes() async throws -> [API.Runtime] { try await api.runtimeList().runtimes }
  func performance() async throws -> API.ControlDaemonPerformanceOutput { try await api.daemonPerformance() }
  func externalThreads() async throws -> API.ControlExternalDiscoverOutput {
    try await api.externalDiscover(input: .init(limit: 256), timeout: 35)
  }
  func externalHistory(_ thread: ExternalThread) async throws -> API.ControlExternalHistoryOutput {
    try await api.externalHistory(input: .init(
      target: .init(provider: thread.provider, machine: thread.host, threadId: thread.threadId)), timeout: 35)
  }
  func adopt(_ thread: ExternalThread, mode: API.ControlExternalAdoptInputMode) async throws -> Peer {
    let writer = mode == .takeover ? thread.writerRuntime : nil
    return try await api.externalAdopt(input: .init(
      provider: thread.provider, threadId: thread.threadId, profile: thread.profile, mode: mode,
      confirmWriterPid: writer?.pid, confirmWriterStartTime: writer?.startTime, chatEnabled: true), timeout: Self.slow).session.target
  }
}

/// Why something did not work, in one sentence for a person.
enum Trouble {
  static func text(_ error: any Error) -> String {
    switch error {
    case StitchClientError.unreachable: "StitchMux is not running on this Mac."
    case StitchClientError.timedOut: "StitchMux did not answer in time."
    case StitchClientError.interrupted: "The connection to StitchMux broke off."
    case StitchClientError.server(let refusal): refusal.message
    case StitchClientError.undecodable(let operation, let path, let reason):
      "StitchMux sent an answer this app cannot read: \(operation), \(path.isEmpty ? "the answer" : path): \(reason)"
    default: error.localizedDescription
    }
  }
}
