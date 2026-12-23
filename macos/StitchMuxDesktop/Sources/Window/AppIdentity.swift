import AppKit

enum AppIdentity {
  static let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "StitchMux"
  static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
  static let isDevelopment = Bundle.main.bundleIdentifier?.hasSuffix(".dev") == true

  /// What stands for StitchMux in the menu bar: `menu-bar.svg`, in the colour of the bar.
  static func menuIcon() -> NSImage {
    let image = AgentMarks.all["stitchmux"].flatMap { Data(base64Encoded: $0.png) }.flatMap(NSImage.init(data:)) ?? NSImage()
    image.size = NSSize(width: 18, height: 18)
    image.isTemplate = true
    image.accessibilityDescription = name
    return image
  }
}

/// The app shows a Dock icon only while its window is open.
@MainActor
enum DockPresence {
  static func show(activating: Bool = true) {
    NSApp.setActivationPolicy(.regular)
    if AppIdentity.isDevelopment { NSApp.dockTile.badgeLabel = "DEV" }
    if activating { NSApp.activate() }
  }
  static func hide() { NSApp.setActivationPolicy(.accessory) }
}
