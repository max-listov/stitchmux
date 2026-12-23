import AppKit
import Observation
import SwiftUI

/// What a project looks like, as its repository declares it. The session it came with knows where
/// the picture is read.
struct ProjectFace: Equatable, Sendable {
  let name: String?
  /// The digest of the picture; the same picture has the same one on every machine.
  let picture: String?
  let address: String

  init(_ declared: API.ProjectPresentation, address: String) {
    name = declared.shortName
    picture = declared.asset?.sha256
    self.address = address
  }
}

/// The pictures of projects: each is asked for once and kept by its digest, in memory and on disk.
@MainActor @Observable
final class ProjectPictures {
  static let shared = ProjectPictures(control: .standard)
  /// The largest place is 34 pt on a display with two pixels to a point.
  nonisolated private static let side = 96
  private static let pause: TimeInterval = 60

  private var ready: [String: NSImage] = [:]
  @ObservationIgnored private var asked: [String: Date] = [:]
  @ObservationIgnored private let control: Control
  @ObservationIgnored private let folder: URL

  init(control: Control, folder: URL? = nil) {
    self.control = control
    self.folder = folder ?? URL.cachesDirectory
      .appending(path: Bundle.main.bundleIdentifier ?? "StitchMux").appending(path: "faces")
  }

  /// The picture, or nil until it is here. Asking is what fetches it.
  func image(_ face: ProjectFace) -> NSImage? {
    guard let digest = face.picture else { return nil }
    if let image = ready[digest] { return image }
    if asked[digest].map({ Date.now.timeIntervalSince($0) > Self.pause }) ?? true {
      asked[digest] = .now
      Task { await fetch(digest, of: face.address) }
    }
    return nil
  }

  private func fetch(_ digest: String, of address: String) async {
    let file = folder.appending(path: "\(digest).png")
    if let image = await Task.detached(operation: { Self.open(file) }).value {
      ready[digest] = image
      return
    }
    guard let bytes = try? await control.picture(address, digest: digest),
          let small = Self.shrink(bytes) else { return }
    ready[digest] = NSImage(data: small)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try? small.write(to: file, options: .atomic)
  }

  nonisolated private static func open(_ file: URL) -> NSImage? {
    (try? Data(contentsOf: file)).flatMap(NSImage.init(data:))
  }

  /// A drawing or a photograph of any size as one small bitmap: it is drawn at every scroll.
  static func shrink(_ bytes: Data) -> Data? {
    guard let image = NSImage(data: bytes), image.size.width > 0, image.size.height > 0,
          let canvas = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
    else { return nil }
    // Whole and centred: a face that is not square keeps its proportions.
    let scale = CGFloat(side) / max(image.size.width, image.size.height)
    let size = NSSize(width: image.size.width * scale, height: image.size.height * scale)
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvas)
    NSGraphicsContext.current?.imageInterpolation = .high
    image.draw(in: NSRect(x: (CGFloat(side) - size.width) / 2, y: (CGFloat(side) - size.height) / 2,
                          width: size.width, height: size.height))
    return canvas.representation(using: .png, properties: [:])
  }
}

/// The face of a project: its picture, or its letters while there is none. A folder that belongs to
/// no project is shown as a folder.
struct ProjectIcon: View {
  let project: String?
  let face: ProjectFace?
  var size: CGFloat = 18

  init(project: String?, face: ProjectFace?, size: CGFloat = 18) {
    (self.project, self.face, self.size) = (project, face, size)
  }
  init(_ session: Session, size: CGFloat = 18) { self.init(project: session.project, face: session.face, size: size) }

  var body: some View {
    Group {
      if let image = face.flatMap(ProjectPictures.shared.image) {
        Image(nsImage: image).resizable().interpolation(.high)
          .clipShape(.rect(cornerRadius: size * 0.22, style: .continuous))
      } else if let project {
        Text(Self.letters(face?.name ?? project)).font(.system(size: size * 0.44, weight: .bold, design: .rounded))
          .foregroundStyle(.white).frame(width: size, height: size)
          .background(Self.color(project).gradient, in: .rect(cornerRadius: size * 0.24, style: .continuous))
      } else {
        Image(systemName: "folder.fill").font(.system(size: size * 0.68)).foregroundStyle(.tertiary)
      }
    }
    .frame(width: size, height: size).accessibilityHidden(true)
  }

  @MainActor private static var drawn: [String: NSImage] = [:]
  /// The face among words: the picture once it is here, the letters until then.
  @MainActor static func inline(_ project: String, face: ProjectFace?, size: CGFloat) -> NSImage {
    let picture = face.flatMap(ProjectPictures.shared.image)
    let key = "\(picture == nil ? project : face?.picture ?? project) \(size)"
    if let image = drawn[key] { return image }
    let image = NSImage(size: NSSize(width: size, height: size), flipped: false) { area in
      NSBezierPath(roundedRect: area, xRadius: size * 0.24, yRadius: size * 0.24).addClip()
      if let picture { picture.draw(in: area) } else {
        NSColor(color(project)).setFill()
        area.fill()
        let name = NSAttributedString(string: letters(face?.name ?? project), attributes: [
          .font: NSFont.systemFont(ofSize: size * 0.44, weight: .bold), .foregroundColor: NSColor.white])
        let extent = name.size()
        name.draw(at: NSPoint(x: area.midX - extent.width / 2, y: area.midY - extent.height / 2))
      }
      return true
    }
    drawn[key] = image
    return image
  }

  /// `the-shop` is TS, `StitchMux` is SM and `api` is A.
  static func letters(_ name: String) -> String {
    let words = name.split { !$0.isLetter && !$0.isNumber }
    if words.count > 1 { return words.prefix(2).compactMap(\.first).map { $0.uppercased() }.joined() }
    let capitals = name.filter(\.isUppercase)
    return capitals.count > 1 ? String(capitals.prefix(2)) : name.prefix(1).uppercased()
  }

  /// The same project has the same colour in every list and after every start.
  static func color(_ project: String) -> Color {
    let sum = project.utf8.reduce(UInt32(2_166_136_261)) { ($0 ^ UInt32($1)) &* 16_777_619 }
    return Color(hue: Double(sum % 360) / 360, saturation: 0.5, brightness: 0.62)
  }
}

/// A session on its own: the face of its project with the mark of its agent.
struct SessionFace: View {
  let session: Session
  var size: CGFloat = 24
  var body: some View {
    ProjectIcon(session, size: size).overlay(alignment: .bottomTrailing) {
      AgentIcon(name: session.agent, size: size * 0.42).padding(size * 0.06).background(.background, in: .circle)
        .offset(x: size * 0.17, y: size * 0.13)
    }
  }
}
