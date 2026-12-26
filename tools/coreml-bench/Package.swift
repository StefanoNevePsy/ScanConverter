// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "coreml-bench",
    platforms: [.macOS(.v15)],
    targets: [
        .executableTarget(name: "coreml-bench", path: "Sources/coreml-bench")
    ]
)
