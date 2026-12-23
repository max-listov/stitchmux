import Foundation
import Observation

/// StitchMux carries this app's source: once it is newer than the app, the app offers to be built again.
@MainActor
@Observable
final class AppUpdate {
  private(set) var isRunning = false
  private(set) var failure: String?

  /// The version to move to, or nil when the app is as new as the StitchMux it talks to.
  func available(_ stitchmux: String) -> String? {
    guard AppIdentity.version != "0", !AppIdentity.isDevelopment, !stitchmux.isEmpty,
          AppIdentity.version.compare(stitchmux, options: .numeric) == .orderedAscending else { return nil }
    return stitchmux
  }

  /// The installer quits this app once the new one is built, and opens the new one. It outlives us,
  /// so it writes to a file: a pipe would break under it.
  func start() {
    guard !isRunning else { return }
    guard let path = Command.path else { return failure = "The stitchmux command was not found on this Mac." }
    failure = nil
    let log = FileManager.default.temporaryDirectory.appending(path: "stitchmux-app-install.log")
    do {
      try Data().write(to: log)
      let output = try FileHandle(forWritingTo: log)
      let process = Process()
      process.executableURL = URL(filePath: path)
      process.arguments = ["app", "install"]
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = output
      process.standardError = output
      process.terminationHandler = { [weak self] ended in
        let text = (try? String(contentsOf: log, encoding: .utf8))?.trimmed ?? ""
        let status = ended.terminationStatus
        Task { @MainActor in
          self?.isRunning = false
          if status != 0 { self?.failure = text.isEmpty ? "The installer ended with status \(status)." : text }
        }
      }
      try process.run()
      isRunning = true
    } catch { failure = error.localizedDescription }
  }
}
