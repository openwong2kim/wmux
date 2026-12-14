import CoreGraphics
import Foundation
// Prints every on-screen window of the given pids as JSON lines.
let pids = Set(CommandLine.arguments.dropFirst().compactMap { Int32($0) })
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
for w in list {
  let pid = (w[kCGWindowOwnerPID as String] as? Int32) ?? -1
  if !pids.isEmpty && !pids.contains(pid) { continue }
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  let name = w[kCGWindowName as String] as? String ?? ""
  let owner = w[kCGWindowOwnerName as String] as? String ?? ""
  let layer = w[kCGWindowLayer as String] as? Int ?? 0
  let alpha = w[kCGWindowAlpha as String] as? Double ?? 0
  print("{\"pid\":\(pid),\"owner\":\"\(owner)\",\"name\":\"\(name)\",\"layer\":\(layer),\"alpha\":\(alpha),\"w\":\(b["Width"] ?? 0),\"h\":\(b["Height"] ?? 0)}")
}
