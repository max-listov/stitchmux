import CoreGraphics
import Foundation
let own = CGDirectDisplayID(CommandLine.arguments[1])!
let main = CGDisplayBounds(CGMainDisplayID()), hidden = CGDisplayBounds(own)
func at() -> CGPoint { CGEvent(source: nil)!.location }
func move(_ p: CGPoint) { CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap) }
print("main", main, "hidden", hidden)
let corner = CGPoint(x: hidden.minX < main.minX ? main.minX : main.maxX, y: hidden.minY < main.minY ? main.minY : main.maxY)
let dx: CGFloat = hidden.minX < main.minX ? -1 : 1, dy: CGFloat = hidden.minY < main.minY ? -1 : 1
// inside the main screen the pointer goes where it is told: the control
move(CGPoint(x: main.midX, y: main.midY)); usleep(100_000); print("control, the middle:", at())
var away = 0, longest = 0.0
for round in 1...20 {
  for step in stride(from: -40.0, through: 200, by: 8) { move(CGPoint(x: corner.x + dx * step, y: corner.y + dy * step)); usleep(2000) }
  let t = Date(); var back = false
  while Date().timeIntervalSince(t) < 0.5 { if !hidden.contains(at()) { back = true; break }; usleep(1000) }
  let ms = Date().timeIntervalSince(t) * 1000
  if !back { away += 1 } else { longest = max(longest, ms) }
  if round == 1 { print("after the first push:", at()) }
  move(CGPoint(x: main.midX, y: main.midY)); usleep(30_000)
}
print("stayed on the hidden screen \(away) of 20, the longest way back \(Int(longest)) ms, now", at())
