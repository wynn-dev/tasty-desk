// Posts synthetic input to exercise the One app (needs Accessibility permission for the
// calling terminal). Usage:
//   input move <x> <y>                     mouse move (global points, top-left origin)
//   input drag <x0> <y0> <x1> <y1>         left-button drag in 20 steps
//   input scroll <x> <y> <dy>              trackpad-style pixel scroll
//   input click <x> <y>
//   input key <keycode> [cmd] [shift]      e.g. key 18 cmd  → ⌘1
//   input type <text>
import CoreGraphics
import Foundation

let a = CommandLine.arguments
func f(_ i: Int) -> Double { Double(a[i])! }
let src = CGEventSource(stateID: .hidSystemState)
func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap); usleep(12_000) }
func mouse(_ type: CGEventType, _ x: Double, _ y: Double) {
  post(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left))
}

switch a[1] {
case "move":
  mouse(.mouseMoved, f(2), f(3))
case "click":
  mouse(.leftMouseDown, f(2), f(3)); mouse(.leftMouseUp, f(2), f(3))
case "drag":
  let (x0, y0, x1, y1) = (f(2), f(3), f(4), f(5))
  mouse(.mouseMoved, x0, y0)
  mouse(.leftMouseDown, x0, y0)
  for i in 1...20 { let t = Double(i) / 20; mouse(.leftMouseDragged, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t) }
  mouse(.leftMouseUp, x1, y1)
case "scroll":
  mouse(.mouseMoved, f(2), f(3))
  for _ in 0..<10 { post(CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: Int32(f(4)), wheel2: 0, wheel3: 0)) }
case "key":
  var flags: CGEventFlags = []
  if a.contains("cmd") { flags.insert(.maskCommand) }
  if a.contains("shift") { flags.insert(.maskShift) }
  let code = CGKeyCode(Int(a[2])!)
  let d = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true); d?.flags = flags; post(d)
  let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false); u?.flags = flags; post(u)
case "type":
  for ch in a[2].utf16 {
    let d = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true); d?.keyboardSetUnicodeString(stringLength: 1, unicodeString: [ch]); post(d)
    let u = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false); u?.keyboardSetUnicodeString(stringLength: 1, unicodeString: [ch]); post(u)
  }
default:
  print("unknown command")
}
