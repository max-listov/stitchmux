import SwiftUI

/// One line in the panel and under the sidebar while the app is older than StitchMux.
struct UpdateNotice: View {
  let fleet: FleetStore
  var body: some View {
    let update = fleet.appUpdate
    if update.isRunning {
      HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Building the new version. The app reopens by itself.") }
        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    } else if let version = update.available(fleet.version) {
      VStack(alignment: .leading, spacing: 4) {
        Button("Update the App to \(version)", systemImage: "arrow.down.circle") { update.start() }
        if let failure = update.failure { Text(failure).font(.caption).foregroundStyle(.red).lineLimit(4).help(failure).textSelection(.enabled) }
      }
    }
  }
}
