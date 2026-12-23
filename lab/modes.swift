import CoreGraphics
import AppKit
let main = CGMainDisplayID()
print("now", CGDisplayBounds(main), NSScreen.main?.backingScaleFactor ?? 0, NSScreen.main?.visibleFrame ?? .zero)
let modes = (CGDisplayCopyAllDisplayModes(main, [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary) as? [CGDisplayMode]) ?? []
for m in modes { print(m.width, m.height, m.pixelWidth, m.pixelHeight, m.refreshRate, m.isUsableForDesktopGUI()) }
if let best = modes.filter({ $0.isUsableForDesktopGUI() }).max(by: { $0.width * $0.height < $1.width * $1.height }) {
  print("set", CGDisplaySetDisplayMode(main, best, nil).rawValue, best.width, best.height)
  Thread.sleep(forTimeInterval: 1.5)
  print("then", CGDisplayBounds(main), CGDisplayIsAsleep(main))
}
