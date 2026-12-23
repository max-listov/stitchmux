import AppKit

/// The `stitchmux` program, for the few things the daemon's contract does not carry: what belongs to a
/// shell, and settings a session is launched with.
enum Command {
  struct Failure: LocalizedError { let text: String; var errorDescription: String? { text } }

  static let path: String? = {
    if let given = ProcessInfo.processInfo.environment["STITCHMUX_DESKTOP_COMMAND"] { return given }
    return ["\(NSHomeDirectory())/.local/bin/stitchmux", "/opt/homebrew/bin/stitchmux", "/usr/local/bin/stitchmux"]
      .first { FileManager.default.isExecutableFile(atPath: $0) }
  }()

  @discardableResult
  static func run(_ arguments: [String]) async throws -> String {
    guard let path else { throw Failure(text: "The stitchmux command was not found on this Mac.") }
    return try await Task.detached(priority: .userInitiated) {
      let process = Process()
      process.executableURL = URL(filePath: path)
      process.arguments = arguments
      process.standardInput = FileHandle.nullDevice
      // One pipe for both: the command says why it refused on either of them.
      let output = Pipe()
      process.standardOutput = output
      process.standardError = output
      try process.run()
      let data = output.fileHandleForReading.readDataToEndOfFile()
      process.waitUntilExit()
      let text = String(decoding: data, as: UTF8.self).trimmed
      guard process.terminationStatus == 0 else {
        throw Failure(text: text.isEmpty ? "stitchmux \(arguments.first ?? "") ended with status \(process.terminationStatus)." : text)
      }
      return text
    }.value
  }

  /// Opens the terminal the user chose for `.command` files and runs the command in it.
  @MainActor
  static func openTerminal(_ arguments: [String]) throws {
    guard let path else { throw Failure(text: "The stitchmux command was not found on this Mac.") }
    let folder = FileManager.default.temporaryDirectory.appending(path: "StitchMux", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let file = folder.appending(path: "stitchmux-\(UUID().uuidString.prefix(8)).command")
    let line = ([path] + arguments).map { "'" + $0.replacing("'", with: "'\\''") + "'" }.joined(separator: " ")
    // The file removes itself: it has done its work once the shell has read it.
    try Data("#!/bin/zsh -l\nrm -f -- \"$0\"\nclear\nexec \(line)\n".utf8).write(to: file)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path(percentEncoded: false))
    NSWorkspace.shared.open(file)
  }
}
