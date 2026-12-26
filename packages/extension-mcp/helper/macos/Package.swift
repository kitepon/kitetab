// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "KiteTabMCPHelper",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "kitetab-mcp-helper", targets: ["KiteTabMCPHelper"])
    ],
    targets: [
        .executableTarget(name: "KiteTabMCPHelper")
    ]
)
