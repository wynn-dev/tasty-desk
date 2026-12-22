// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "DeskKeys",
  platforms: [.iOS(.v18)],
  targets: [
    .executableTarget(name: "DeskKeys", path: ".", swiftSettings: [.swiftLanguageMode(.v6)]),
  ]
)
