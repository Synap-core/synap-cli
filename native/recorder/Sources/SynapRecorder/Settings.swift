import AppKit
import Foundation

/// One app the person chose. `bundleId` "default-browser" means the browser
/// macOS opens https links with, read when the rule is matched.
struct AppRule: Equatable {
    var bundleId: String
    var name: String?
    /// When set, only the app's windows whose title contains this text are
    /// recorded, and only while such a window is in front ("Gmail").
    var windowTitle: String?
}

/// `~/.synap/recorder.json` as the recorder reads it. The CLI writes it,
/// validated (`src/lib/recorder/settings.ts`, the one schema); these defaults
/// are the CLI's, kept for a file that is missing or a key that is absent.
struct RecorderSettings: Equatable {
    var mode: String = "all"            // "all" | "buffer"
    var bufferMinutes: Double = 30
    var apps: [AppRule] = RecorderSettings.defaultApps
    var idleSeconds: Double = 120
    var maxMinutes: Double = 10
    var fps: Int = 30
    var maxHeight: Int = 1080
    var codec: String = "h264"          // "h264" | "hevc"
    var mic: Bool = false

    static let defaultApps: [AppRule] = [
        AppRule(bundleId: "com.anthropic.claudefordesktop", name: "Claude", windowTitle: nil),
        AppRule(bundleId: "live.synap.browser", name: "Synap", windowTitle: nil),
        AppRule(bundleId: "com.apple.mail", name: "Mail", windowTitle: nil),
        AppRule(bundleId: "default-browser", name: "Gmail", windowTitle: "Gmail"),
    ]

    static func load(from url: URL) -> (RecorderSettings, String?) {
        var s = RecorderSettings()
        guard let data = try? Data(contentsOf: url) else { return (s, nil) }
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return (s, "\(url.path) is not a JSON object: using the defaults")
        }
        if let m = root["mode"] as? String, m == "all" || m == "buffer" { s.mode = m }
        if let b = root["bufferMinutes"] as? Double, b > 0 { s.bufferMinutes = b }
        if let list = root["apps"] as? [[String: Any]] {
            s.apps = list.compactMap { item in
                guard let id = item["bundleId"] as? String, !id.isEmpty else { return nil }
                let title = (item["windowTitle"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                return AppRule(bundleId: id, name: item["name"] as? String, windowTitle: title)
            }
        }
        if let seg = root["segment"] as? [String: Any] {
            if let v = seg["idleSeconds"] as? Double, v >= 0 { s.idleSeconds = v }
            if let v = seg["maxMinutes"] as? Double, v > 0 { s.maxMinutes = v }
        }
        if let video = root["video"] as? [String: Any] {
            if let v = video["fps"] as? Int, v > 0, v <= 60 { s.fps = v }
            if let v = video["maxHeight"] as? Int, v >= 240 { s.maxHeight = v }
            if let v = video["codec"] as? String, v == "h264" || v == "hevc" { s.codec = v }
        }
        if let audio = root["audio"] as? [String: Any], let mic = audio["mic"] as? Bool { s.mic = mic }
        return (s, nil)
    }
}

/// Where everything lives. One folder, `~/.synap/recorder`.
struct RecorderPaths {
    let home: URL
    var settings: URL { home.appendingPathComponent(".synap/recorder.json") }
    var root: URL { home.appendingPathComponent(".synap/recorder") }
    /// Clips being written. Never read by the sender.
    var recording: URL { root.appendingPathComponent("recording") }
    /// Finished clips waiting for `synap record send` (mode `all`).
    var outbox: URL { root.appendingPathComponent("outbox") }
    /// Finished clips kept only for the last N minutes (mode `buffer`).
    var buffer: URL { root.appendingPathComponent("buffer") }
    var state: URL { root.appendingPathComponent("state.json") }
    var log: URL { root.appendingPathComponent("recorder.log") }

    static let current = RecorderPaths(home: FileManager.default.homeDirectoryForCurrentUser)

    func ensure() {
        for dir in [recording, outbox, buffer] {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
    }
}

/// The browser macOS opens https links with.
func defaultBrowserBundleId() -> String? {
    guard let probe = URL(string: "https://example.com"),
          let appURL = NSWorkspace.shared.urlForApplication(toOpen: probe) else { return nil }
    return Bundle(url: appURL)?.bundleIdentifier
}

/// The rule that matches a running app, if any.
func ruleFor(_ app: NSRunningApplication, in rules: [AppRule]) -> AppRule? {
    let id = app.bundleIdentifier ?? ""
    let browser = rules.contains { $0.bundleId == "default-browser" } ? defaultBrowserBundleId() : nil
    return rules.first { rule in
        if rule.bundleId == "default-browser" { return browser != nil && browser == id }
        if !rule.bundleId.isEmpty { return rule.bundleId == id }
        return false
    }
}

func appendLog(_ line: String) {
    let paths = RecorderPaths.current
    let stamp = ISO8601DateFormatter().string(from: Date())
    let data = Data("\(stamp) \(line)\n".utf8)
    if let handle = try? FileHandle(forWritingTo: paths.log) {
        handle.seekToEndOfFile()
        handle.write(data)
        try? handle.close()
    } else {
        try? data.write(to: paths.log)
    }
}
