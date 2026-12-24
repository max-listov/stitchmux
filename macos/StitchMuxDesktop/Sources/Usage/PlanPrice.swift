import SwiftUI

extension Account {
  /// The plan by the name it is sold under; whose it is, the icon beside it says.
  var planName: String? {
    guard let name = subscription ?? plan ?? limits?.plan else { return nil }
    // Three plans are sold as Pro. Their prices tell them apart.
    if provider == "chatgpt", ["prolite", "promax"].contains(name) { return "Pro" }
    let own = name.hasPrefix("Google AI ") ? String(name.dropFirst(10)) : name
    return own == own.lowercased() ? own.capitalized : own
  }
}

/// A pencil that says what a plan costs a month, for the ones no price is known of and for those who
/// pay another one.
struct PlanPriceButton: View {
  let account: Account
  let actions: SessionActions
  let fleet: FleetStore
  /// Words in place of the pencil, where a price is missing and this is the place to give it.
  var title: String?
  @ViewState private var isOpen = false
  @ViewState private var isSaving = false

  var body: some View {
    Button { isOpen = true } label: {
      if let title { Text(title) } else { Image(systemName: "pencil").foregroundStyle(.secondary).contentShape(.rect) }
    }
    .buttonStyle(.borderless).disabled(isSaving)
    .help("What this plan costs a month").accessibilityLabel("Change the price of \(account.label)")
    .popover(isPresented: $isOpen, arrowEdge: .bottom) {
      PlanPriceEditor(account: account) { usd in
        isOpen = false
        isSaving = true
        actions.attempt("The price was not saved") {
          defer { isSaving = false }
          try await fleet.control.setPrice(usd, of: account.id)
          await fleet.refreshed()
        }
      }
    }
  }
}

struct PlanPriceEditor: View {
  let account: Account
  let save: (Double?) -> Void
  @ViewState private var amount: Double?

  init(account: Account, save: @escaping (Double?) -> Void) {
    (self.account, self.save) = (account, save)
    _amount = State(initialValue: account.monthlyUsd ?? nil)
  }

  var body: some View {
    let options = account.monthlyUsdOptions ?? []
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 2) {
        Text("\(account.planName ?? "This") plan").font(.headline)
        Text(account.label).font(.callout).foregroundStyle(.secondary)
      }
      HStack(spacing: 6) {
        Text("$").foregroundStyle(.secondary)
        TextField("Price", value: $amount, format: .number.precision(.fractionLength(0...2)), prompt: Text("0")).textFieldStyle(.roundedBorder).frame(width: 90).monospacedDigit().onSubmit(done)
        Text("a month").foregroundStyle(.secondary).padding(.trailing, 6)
        ForEach(options.filter { $0 != amount }, id: \.self) { usd in Button(Amount.plan(usd)) { save(usd) } }
      }
      HStack {
        if account.monthlyUsdSource == .set {
          Button(options.count == 1 ? "Use \(Amount.plan(options[0]))" : "Forget") { save(nil) }
        }
        Spacer(minLength: 20)
        Button("Save", action: done).keyboardShortcut(.defaultAction).disabled((amount ?? -1) < 0)
      }
    }
    .padding(14).fixedSize()
  }
  private func done() { if let amount, amount >= 0 { save(amount) } }
}
