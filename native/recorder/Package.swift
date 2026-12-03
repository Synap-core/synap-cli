// swift-tools-version:5.9
// Synap Recorder: a small menu-bar app that records the windows of the apps
// the person chose while one of them is in front (ScreenCaptureKit), and
// writes each clip with an info file into ~/.synap/recorder/outbox for
// `synap record send`. Built only by .github/workflows/recorder.yml on a
// macOS runner (the founder's Mac runs no build); `scripts/bundle.sh` wraps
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
        .testTarget(name: "RecorderCoreTests", dependencies: ["RecorderCore"], path: "Tests/RecorderCoreTests"),
    ]
)
