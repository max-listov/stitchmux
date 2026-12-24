import AppKit
import SwiftUI

/// Every account of the fleet with what is left of its plan, and the profiles of this Mac.
struct AccountsPage: View {
  let fleet: FleetStore
  let actions: SessionActions
  let navigation: Navigation
  let go: (Place) -> Void
  @ViewState private var profiles: [Profile] = []
  @ViewState private var probing = false
  @ViewState private var signingIn: Profile?
  @ViewState private var creating = false
  @ViewState private var naming: Profile?

  var body: some View {
    Form {
      ForEach(fleet.accounts.sorted { ($0.place, $0.label) < ($1.place, $1.label) }) { account in
        Section {
          if let limits = account.limits {
            if !limits.windows.isEmpty { LimitRows(windows: limits.windows) }
            else { Text(limits.error ?? "No limits reported").font(.callout).foregroundStyle(.secondary) }
          } else { Text("No limits reported").font(.callout).foregroundStyle(.secondary) }
          ForEach(account.profiles, id: \.place) { place($0) }
        } header: { header(account) }
      }
      Section {
        ForEach(profiles) { profile in
          HStack(spacing: 8) {
            AgentIcon(name: profile.agent.rawValue, size: 16)
            VStack(alignment: .leading, spacing: 1) {
              HStack(spacing: 6) {
                Text(profile.title)
                if profile.title != profile.name { Text(profile.name).foregroundStyle(.secondary) }
              }
              Text(profile.email ?? "Not signed in").font(.caption).foregroundStyle(profile.email == nil ? .orange : .secondary)
            }
            Spacer()
            Button("Show Sessions") {
              navigation.filter = "\(profile.agent.rawValue)-\(profile.name)"
              go(.sessions)
            }
            if profile.email == nil { Button("Sign In…") { signingIn = profile } }
            if profile.email != nil || profile.agent == .claude {
              Menu {
                if profile.agent == .claude { Button("Rename…") { naming = profile } }
                if profile.email != nil {
                  Button("Sign In Again…") { signingIn = profile }
                  Button("Sign Out…", role: .destructive) { signOut(profile) }
                }
              } label: { Image(systemName: "ellipsis") }
                .menuIndicator(.hidden).fixedSize().accessibilityLabel("Actions for \(profile.title)")
            }
          }
        }
        Button("New Profile…") { creating = true }
      } header: { Text("Profiles on This Mac") }
    }
    .formStyle(.grouped)
    .overlay { if fleet.accounts.isEmpty, profiles.isEmpty { if let problem = fleet.problem { ProblemView(problem: problem, isUnreachable: fleet.isUnreachable) } else if !fleet.loaded { ProgressView() } } }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      HStack {
        if probing { ProgressView().controlSize(.small) }
        Spacer()
        Button("Check Limits Now") { probe() }.disabled(probing)
      }
      .padding(.horizontal, 20).frame(height: 44).background(.bar).overlay(alignment: .top) { Divider() }
    }
    .task { await load() }
    .sheet(item: $signingIn) { profile in
      SignInSheet(control: fleet.control, profile: profile) {
        signingIn = nil
        Task { await load(); fleet.refresh() }
      }
    }
    .sheet(item: $naming) { profile in
      RenameProfileSheet(control: fleet.control, profile: profile) { changed in
        naming = nil
        if changed { Task { await load(); await fleet.refreshed() } }
      }
    }
    .sheet(isPresented: $creating) {
      NewProfileSheet(control: fleet.control) { made in
        creating = false
        Task {
          await load()
          if let made { signingIn = profiles.first { $0.id == made } }
        }
      }
    }
  }

  private func header(_ account: Account) -> some View {
    HStack(spacing: 7) {
      AgentIcon(name: account.provider, size: 15)
      Text(account.label).textSelection(.enabled)
      if let plan = account.planName {
        HStack(spacing: 4) {
          if let monthly = account.monthlyUsd ?? nil {
            Text("\(plan) · \(Amount.plan(monthly)) a month").foregroundStyle(.secondary)
            PlanPriceButton(account: account, actions: actions, fleet: fleet)
          } else {
            Text(plan).foregroundStyle(.secondary)
            PlanPriceButton(account: account, actions: actions, fleet: fleet, title: "Set Price…").tint(.orange)
          }
        }
      }
      if let term = term(account) { Text(term).foregroundStyle(.tertiary) }
      Spacer()
      if let limits = account.limits, let at = Time.date(limits.observedAt) { Text("read \(Time.stamp(at))").font(.caption).foregroundStyle(.tertiary) }
    }
  }
  /// What the vendor's own files say of the subscription.
  private func term(_ account: Account) -> String? {
    func day(_ value: String?) -> String? { Time.date(value)?.formatted(.dateTime.day().month(.abbreviated).year()) }
    if let until = day(account.paidUntil) { return "paid until \(until)" }
    return day(account.subscribedAt).map { "since \($0)" }
  }
  private func place(_ profile: API.AccountProfile) -> some View {
    HStack {
      Text(profile.place)
      Spacer()
      if let error = profile.error { Text(error).foregroundStyle(.red).lineLimit(2) }
      else if profile.signedOutAt != nil { Text("signed out").foregroundStyle(.orange) }
      else if let ends = Time.date(profile.loginExpiresAt) {
        Text("login ends \(Time.stamp(ends))").foregroundStyle(ends.timeIntervalSinceNow < 3 * 86_400 ? Color.orange : .secondary)
      }
      Text(Amount.count(profile.sessions, "session")).foregroundStyle(.secondary)
    }
    .font(.callout)
  }

  private func load() async { profiles = (try? await fleet.control.profiles()) ?? profiles }
  private func probe() {
    probing = true
    Task {
      do { _ = try await fleet.control.host.accountProbe(input: .init(force: true)) } catch { actions.tell("The limits were not checked", Trouble.text(error)) }
      await fleet.refreshed()
      probing = false
    }
  }
  private func signOut(_ profile: Profile) {
    actions.attempt("“\(profile.name)” was not signed out") {
      let count = fleet.sessions.filter { $0.isLocal && $0.row.agent?.rawValue == profile.agent.rawValue && $0.profile == profile.name }.count
      guard await actions.confirm("Sign “\(profile.name)” out of \(AgentIcon.title(profile.agent.rawValue))?",
        count == 0 ? "" : "\(Amount.count(count, "session uses", "sessions use")) this profile and will not work until it is signed in again.",
        button: "Sign Out", isDestructive: true) else { return }
      switch try await fleet.control.host.profileAuthLogout(input: .init(agent: profile.agent, profile: profile.name)) {
      case .failed(let answer): throw Command.Failure(text: answer.reason)
      case .unsupported(let answer): throw Command.Failure(text: answer.reason)
      case .loggedOut, .unrecognized: break
      }
      await load()
    }
  }
}

/// The name is for commands and links, the label for people. Neither moves a session.
struct RenameProfileSheet: View {
  let control: Control
  let profile: Profile
  let close: (_ changed: Bool) -> Void
  @ViewState private var name: String
  @ViewState private var label: String
  @ViewState private var failure: String?

  init(control: Control, profile: Profile, close: @escaping (Bool) -> Void) {
    (self.control, self.profile, self.close) = (control, profile, close)
    _name = State(initialValue: profile.name)
    _label = State(initialValue: profile.ownLabel == true ? profile.label ?? "" : "")
  }

  var body: some View {
    SheetFrame(title: "Rename Profile", detail: "Its sessions go on as they are.", width: 420) {
      Form {
        TextField("Label", text: $label, prompt: Text(profile.email.map { String($0.prefix { $0 != "@" }) } ?? "The account"))
        TextField("Name", text: $name)
      }
      .formStyle(.columns)
      if let failure { Text(failure).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    } buttons: {
      Button("Cancel", role: .cancel) { close(false) }.keyboardShortcut(.cancelAction)
      Button("Rename") {
        Task {
          do {
            _ = try await control.rename(profile: profile.name, to: name.trimmed, label: label.isBlank ? nil : label.trimmed)
            close(true)
          } catch { failure = Trouble.text(error) }
        }
      }
      .keyboardShortcut(.defaultAction).disabled(name.isBlank)
    }
  }
}

struct NewProfileSheet: View {
  let control: Control
  let close: (_ made: String?) -> Void
  @ViewState private var agent = API.HostProfileCreateInputAgent.claude
  @ViewState private var name = ""
  @ViewState private var failure: String?
  var body: some View {
    SheetFrame(title: "New Profile", detail: "A separate login with its own settings and limits.", width: 420) {
      Form {
        Picker("Agent", selection: $agent) { ForEach(API.HostProfileCreateInputAgent.allCases, id: \.self) { Text(AgentIcon.title($0.rawValue)).tag($0) } }
        TextField("Name", text: $name)
      }
      .formStyle(.columns)
      if let failure { Text(failure).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    } buttons: {
      Button("Cancel", role: .cancel) { close(nil) }.keyboardShortcut(.cancelAction)
      Button("Create") {
        Task {
          do {
            _ = try await control.host.profileCreate(input: .init(agent: agent, profile: name.trimmed))
            close("\(agent.rawValue)/\(name.trimmed)")
          } catch { failure = Trouble.text(error) }
        }
      }
      .keyboardShortcut(.defaultAction).disabled(name.isBlank)
    }
  }
}

/// Signing in happens at the vendor's own page. A code is typed back only when the vendor shows one.
struct SignInSheet: View {
  let control: Control
  let profile: Profile
  let close: () -> Void
  @ViewState private var state: SignIn?
  @ViewState private var code = ""
  @ViewState private var busy = false
  @ViewState private var failure: String?

  var body: some View {
    SheetFrame(title: "Sign In to \(AgentIcon.title(profile.agent.rawValue))", detail: "Profile “\(profile.name)”", width: 460) {
      if let state {
        if let page = state.page {
          Text(state.flow == nil && state.userCode == nil ? "Sign in on the page that opened in your browser." : "1. Sign in on the page that opened in your browser.")
          Button("Open the Page Again") { NSWorkspace.shared.open(page) }
        }
        if let given = state.userCode {
          HStack { Text("2. Enter this code there:"); Text(given).font(.title3.monospaced().weight(.semibold)).textSelection(.enabled) }
        } else if state.flow != nil {
          Text("2. Paste the code the page shows.")
          TextField("Code", text: $code).onSubmit(finish)
        }
        if let command = state.command {
          Text("Run this in a terminal:")
          Text(command.joined(separator: " ")).font(.body.monospaced()).textSelection(.enabled)
        }
        if state.isDone { Label(state.email.map { "Signed in as \($0)" } ?? "Signed in", systemImage: "checkmark.circle.fill").foregroundStyle(.green) }
        if let detail = state.detail { Text(detail).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      } else if failure == nil { ProgressView().controlSize(.small) }
      if let failure { Text(failure).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    } buttons: {
      if busy { ProgressView().controlSize(.small) }
      if state?.flow != nil, state?.userCode == nil {
        Button("Cancel", role: .cancel, action: close).keyboardShortcut(.cancelAction)
        Button("Sign In", action: finish).keyboardShortcut(.defaultAction).disabled(busy || code.isBlank)
      } else { Button("Done", action: close).keyboardShortcut(.defaultAction) }
    }
    .task {
      do {
        let answer = SignIn(try await control.host.profileAuthStart(input: .init(agent: profile.agent, profile: profile.name)))
        state = answer
        // In the other cases the agent's own program has opened the browser.
        if answer.flow != nil || answer.userCode != nil, let page = answer.page { NSWorkspace.shared.open(page) }
      } catch { failure = Trouble.text(error) }
    }
  }
  private func finish() {
    guard let flow = state?.flow, !code.isBlank else { return }
    busy = true
    failure = nil
    Task {
      do {
        let answer = try await control.host.profileAuthRespond(input: .init(
          agent: profile.agent, profile: profile.name, flowId: flow, codeOrUrl: code.trimmed))
        if case .failed(let refusal) = answer { failure = refusal.reason } else { close() }
      } catch { failure = Trouble.text(error) }
      busy = false
    }
  }
}
