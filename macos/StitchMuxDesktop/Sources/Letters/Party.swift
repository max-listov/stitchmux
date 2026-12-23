import SwiftUI

/// Somebody who writes letters: a session, or a program, or the person.
struct Party {
  let address: String
  let session: Session?
  let agent: String?

  @MainActor init(_ address: String, raw: String? = nil, fleet: FleetStore) {
    self.address = address
    session = fleet.session(address)
    agent = session?.agent ?? raw.flatMap(Self.agent)
  }
  var name: String { session?.name ?? String(address.split(separator: ":", maxSplits: 1).last ?? "") }
  /// The machine, where it is not this one.
  @MainActor func place(besides here: String?) -> String? {
    let machine = address.split(separator: ":", maxSplits: 1)
    return machine.count == 2 && String(machine[0]) != here ? String(machine[0]) : nil
  }

  /// The program that wrote, from the full address a log keeps: `stitchmux/claude@…`.
  nonisolated static func agent(_ raw: String) -> String? {
    if raw.hasPrefix("codex-app@") { return "codex" }
    guard let match = raw.prefixMatch(of: #/stitchmux\/([a-z]+)@/#), !["cli", "service"].contains(match.1) else { return nil }
    return String(match.1)
  }
}

/// Whose letter it is, the way sessions look everywhere: the project, the program and the name.
struct PartyLine: View {
  let party: Party
  var here: String?
  var size: CGFloat = 15

  var body: some View {
    HStack(spacing: 6) {
      if party.address == "owner" {
        Image(systemName: "person.crop.circle.fill").font(.system(size: size)).foregroundStyle(.secondary)
        Text("You")
      } else {
        if let session = party.session { ProjectIcon(session, size: size) } else { ProjectIcon(project: nil, face: nil, size: size) }
        AgentIcon(name: party.agent, size: size - 2)
        Text(party.name)
        if let place = party.place(besides: here) { Text(place).font(.caption).foregroundStyle(.tertiary) }
      }
    }
    .lineLimit(1).truncationMode(.middle)
  }
}
