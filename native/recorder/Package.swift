// swift-tools-version:5.9
// Synap Recorder: a small menu-bar app that records the windows of the apps
// the person chose while one of them is in front (ScreenCaptureKit), and
// writes each clip with an info file into its storage folder's outbox/ for
// `synap record send`. Built by .github/workflows/recorder.yml on a macOS
// runner; `scripts/bundle.sh` wraps
// the binary into SynapRecorder.app.
//
// Swift 5 language mode on purpose: the capture callbacks arrive on a serial
// queue of ours, and Swift 6's strict checking would turn every
// ScreenCaptureKit / AVFoundation type that is not Sendable into an error.
import PackageDescription

let package = Package(
    name: "SynapRecorder",
    platforms: [.macOS(.v13)],
    targets: [
        // The privacy-critical rules, pure: `swift test` proves them.
        .target(name: "RecorderCore", path: "Sources/RecorderCore"),
        .executableTarget(
            name: "SynapRecorder",
            dependencies: ["RecorderCore"],
            path: "Sources/SynapRecorder",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("Carbon"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("ScreenCaptureKit"),
            ]
        ),
        .testTarget(name: "RecorderCoreTests", dependencies: ["RecorderCore"], path: "Tests/RecorderCoreTests", exclude: ["app-rules.cases.json", "keep-free.cases.json"]),
    ]
)
