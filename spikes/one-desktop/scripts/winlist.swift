// Lists on-screen windows (JSON) owned by the given PIDs: id, pid, name, bounds.
// Usage: winlist <pid> [pid...]
import CoreGraphics
import Foundation

let pids = Set(CommandLine.arguments.dropFirst().compactMap { Int32($0) })
let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
var out: [[String: Any]] = []
for w in info {
  guard let pid = w[kCGWindowOwnerPID as String] as? Int32, pids.isEmpty || pids.contains(pid) else { continue }
  guard (w[kCGWindowLayer as String] as? Int) == 0 else { continue }
  out.append([
    "id": w[kCGWindowNumber as String] as? Int ?? 0,
    "pid": pid,
    "owner": w[kCGWindowOwnerName as String] as? String ?? "",
    "name": w[kCGWindowName as String] as? String ?? "",
    "bounds": w[kCGWindowBounds as String] ?? [:],
  ])
}
let data = try! JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8)!)
