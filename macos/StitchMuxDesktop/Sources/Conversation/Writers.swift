import Foundation

/// Letters with the face of whoever wrote them.
extension Entry {
  /// The session a letter is from.
  var writerAddress: String? {
    if case .user(let badge, _) = kind { badge.address } else { nil }
  }
}

extension [String: Entry.Writer] {
  /// What the fleet knows of these sessions. A machine is named where it is not `machine`.
  @MainActor init(_ addresses: some Sequence<String>, fleet: FleetStore, besides machine: String?) {
    self.init(uniqueKeysWithValues: addresses.map { address in
      let party = Party(address, fleet: fleet)
      return (address, Entry.Writer(
        name: party.name, place: party.place(besides: machine), agent: party.session?.agent, project: party.session?.project, face: party.session?.face,
        isPictured: party.session?.face.flatMap(ProjectPictures.shared.image) != nil))
    })
  }
}

extension [Entry] {
  func signed(by writers: [String: Entry.Writer]) -> [Entry] {
    guard !writers.isEmpty else { return self }
    return map { entry in
      guard case .user(var badge, let text) = entry.kind, let address = badge.address, let writer = writers[address] else { return entry }
      badge.writer = writer
      var entry = entry
      entry.kind = .user(badge, text)
      return entry
    }
  }
}
