import SwiftUI

/// The machines of the fleet, this one in detail, and the app's own settings.
struct MachinesPage: View {
  let fleet: FleetStore
  let actions: SessionActions
  let notifier: Notifier
  let adopt: () -> Void
  @ViewState private var doctor: Doctor?
  @ViewState private var performance: API.ControlDaemonPerformanceOutput?
  @ViewState private var grants: [Grant] = []
  @ViewState private var requests: [GrantRequest] = []
  @ViewState private var opensAtLogin = LoginItem.isOn
  @ViewState private var showsVoice = VoiceStore.shared.isOn
  @ViewState private var updating = false

  var body: some View {
    Form {
      if !requests.isEmpty {
        Section("Applications Asking for Access") {
          ForEach(requests) { request in
            HStack {
              ApplicationRow(name: request.label ?? request.appId, scope: request.scope, operations: request.operations)
              Spacer()
              Button("Deny") { decide(request, false) }
              Button("Allow") { decide(request, true) }.buttonStyle(.borderedProminent)
            }
          }
        }
      }
      Section("Machines") {
        ForEach(fleet.machines, id: \.machine) { machine in
          HStack(spacing: 10) {
            Image(systemName: "desktopcomputer").foregroundStyle(machine.ok ? Color.green : .red).frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
              Text(machine.machine).fontWeight(.medium)
              if let error = machine.error { Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled) }
              else if let fallback = machine.fallback { Text(fallback).font(.callout).foregroundStyle(.orange) }
            }
            Spacer()
            if machine.ok {
              let running = machine.sessions.filter(\.running).count
              Text("\(running) awake of \(machine.sessions.filter { !$0.archived }.count)").foregroundStyle(.secondary)
              Text(machine.version).monospacedDigit().foregroundStyle(machine.behind == nil ? Color.secondary : .orange)
                .help(machine.behind.map { "Behind: \($0.rawValue)" } ?? "StitchMux version")
            }
          }
        }
      }
      Section("This Mac") {
        Button("Put Idle Sessions to Sleep…") { sleepIdle() }
        Button("Restart Every Awake Session…") { restartAll() }
        Button("Take Over a Conversation…", action: adopt)
        HStack {
          Button("Check for StitchMux Updates") { update() }.disabled(updating)
          if updating { ProgressView().controlSize(.small) }
        }
        if let doctor {
          Fact("StitchMux", doctor.version)
          Fact("System", doctor.os == "darwin" ? "macOS" : doctor.os)
          Fact("Configuration", shortPath(doctor.configFile), help: doctor.configFile)
          Fact("State", shortPath(doctor.stateDir), help: doctor.stateDir)
        }
        if let performance, performance.elapsedMs > 0 {
          let share = (performance.cpu.userUs + performance.cpu.systemUs) / 1000 / performance.elapsedMs
          Fact("Daemon CPU", share.formatted(.percent.precision(.fractionLength(1))), help: "Since the daemon started counting")
        }
      }
      if let doctor {
        Section("Agents on This Mac") {
          ForEach(doctor.providers) { provider in
            HStack(spacing: 8) {
              AgentIcon(name: provider.provider.rawValue, size: 16)
              VStack(alignment: .leading, spacing: 1) {
                Text(AgentIcon.title(provider.provider.rawValue))
                if let error = provider.error { Text(error).font(.caption).foregroundStyle(.orange) }
                else if let path = provider.configuredPath { Text(shortPath(path)).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
              }
              Spacer()
              if let version = provider.version { Text(version).monospacedDigit().foregroundStyle(provider.supported == false ? Color.orange : .secondary) }
            }
          }
          ForEach(Array(doctor.pathConflicts.enumerated()), id: \.offset) { _, conflict in
            Label("\(AgentIcon.title(conflict.provider.rawValue)): \(conflict.detail)", systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.orange)
          }
        }
      }
      if !grants.isEmpty {
        Section("Applications with Access") {
          ForEach(grants) { grant in
            HStack {
              ApplicationRow(name: grant.label ?? grant.appId, scope: grant.scope, operations: grant.operations, until: Time.date(grant.expiresAt))
              Spacer()
              Button("Revoke…") { revoke(grant) }
            }
          }
        }
      }
      Section("This App") {
        Toggle("Notify me when a session waits for me", isOn: Binding(get: { notifier.isOn }, set: { notifier.set($0) }))
        if notifier.isOn, notifier.isBlocked {
          HStack { Text("macOS blocks notifications from this app.").foregroundStyle(.orange); Spacer(); Button("Open Settings") { Notifier.openSettings() } }
        }
        Toggle("Open at login", isOn: Binding(get: { opensAtLogin }, set: { on in
          do { try LoginItem.set(on) } catch { actions.tell("The setting was not changed", error.localizedDescription) }
          opensAtLogin = LoginItem.isOn
        }))
        if VoiceStore.shared.command != nil {
          Toggle(isOn: Binding(get: { showsVoice }, set: { showsVoice = $0; VoiceStore.shared.isOn = $0 })) {
            Text("Show Gecko Voice recordings")
            Text("A dictated message gets its recording and the pictures taken while speaking.").foregroundStyle(.secondary)
          }
        }
        Fact("Version", AppIdentity.version)
      }
    }
    .formStyle(.grouped)
    .task {
      async let health = try? fleet.control.host.hostDoctor()
      async let speed = try? fleet.control.performance()
      (doctor, performance) = await (health, speed)
    }
    .task {
      while !Task.isCancelled {
        await loadGrants()
        try? await Task.sleep(for: .seconds(10))
      }
    }
  }

  private func loadGrants() async {
    async let held = try? fleet.control.host.grantList().grants.filter { grant in
      grant.revokedAt == nil && Time.date(grant.expiresAt).map { $0 > .now } ?? true
    }
    async let asked = try? fleet.control.host.grantRequestList().requests.filter { $0.status == .pending }
    let (nextGrants, nextRequests) = await (held ?? grants, asked ?? requests)
    if nextGrants != grants { grants = nextGrants }
    if nextRequests != requests { requests = nextRequests }
  }
  private func decide(_ request: GrantRequest, _ approve: Bool) {
    actions.attempt("The answer was not recorded") {
      if approve {
        let name = request.label ?? request.appId
        guard await actions.confirm("Give “\(name)” access to StitchMux?",
          "\(ApplicationRow.reach(request.scope))\n\nIt may: \(request.operations.joined(separator: ", "))", button: "Allow") else { return }
        let receipt = try await fleet.control.host.grantRequestApprove(input: .init(requestId: request.requestId))
        actions.showText("Token for \(name) — shown once", receipt.token)
      } else { _ = try await fleet.control.host.grantRequestDeny(input: .init(requestId: request.requestId)) }
      await loadGrants()
    }
  }
  private func revoke(_ grant: Grant) {
    actions.attempt("The access was not revoked") {
      guard await actions.confirm("Revoke the access of “\(grant.appId)”?", "It stops working with StitchMux at once.", button: "Revoke", isDestructive: true) else { return }
      _ = try await fleet.control.host.grantRevoke(input: .init(grantId: grant.grantId))
      await loadGrants()
    }
  }
  private func sleepIdle() {
    actions.attempt("The sessions were not put to sleep") {
      // The same question is asked twice: first for what would happen, then to do it.
      let plan = try await fleet.control.sleepIdle(minutes: 30, dryRun: true).filter { $0.outcome == .wouldSleep }
      guard !plan.isEmpty else { return actions.tell("Nothing to put to sleep", "No session on this Mac has been idle for 30 minutes.") }
      guard await actions.confirm("Put \(Amount.count(plan.count, "idle session")) to sleep?",
        plan.map(\.target.session).sorted().joined(separator: ", "), button: "Put to Sleep") else { return }
      _ = try await fleet.control.sleepIdle(minutes: 30, dryRun: false)
      fleet.refresh()
    }
  }
  private func restartAll() {
    actions.attempt("Not every session was restarted") {
      let awake = fleet.sessions.filter { $0.isLocal && $0.row.running }
      let working = awake.filter(\.presence.isBusy).count
      guard await actions.confirm("Restart \(Amount.count(awake.count, "session"))?",
        working > 0 ? "\(Amount.count(working, "session is", "sessions are")) working now and will be interrupted." : "They restart one after another.",
        button: "Restart") else { return }
      try await Command.run(["restart", "--all"])
      fleet.refresh()
    }
  }
  private func update() {
    updating = true
    Task {
      do {
        let found = try await Command.run(["update", "--check"])
        if await actions.confirm("StitchMux \(doctor?.version ?? fleet.version)", found, button: "Update") {
          actions.showText("Update", try await Command.run(["update"]))
        }
      } catch { actions.tell("The update did not work", Trouble.text(error)) }
      updating = false
    }
  }
}

private struct ApplicationRow: View {
  let name: String
  let scope: API.Scope
  let operations: [String]
  var until: Date?
  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(name).textSelection(.enabled)
      Text([Self.reach(scope), Amount.count(operations.count, "operation"), until.map { "until \(Time.stamp($0))" }].compactMap { $0 }.joined(separator: " · "))
        .font(.caption).foregroundStyle(.secondary).help(operations.joined(separator: "\n"))
    }
  }
  static func reach(_ scope: API.Scope) -> String {
    switch scope {
    case .ownedOnly: "Only sessions it created"
    case .explicitBindings: "Sessions you name"
    case .all: "Every session on this Mac"
    case .unrecognized(let name): name
    }
  }
}
