import AppKit
import CoreGraphics
import Foundation
import RecorderCore

/// Where everything lives. One folder, `~/.synap/recorder`, readable by this
/// user only (0700; the process umask is 077, so its files are 0600).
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
    /// What a crash left half-written: kept, never sent, never deleted by the app.
    var unfinished: URL { root.appendingPathComponent("unfinished") }
    var state: URL { root.appendingPathComponent("state.json") }
    var log: URL { root.appendingPathComponent("recorder.log") }
    var lock: URL { root.appendingPathComponent("app.lock") }

    static let current = RecorderPaths(home: FileManager.default.homeDirectoryForCurrentUser)

    func ensure() {
        let fm = FileManager.default
        for dir in [root, recording, outbox, buffer, unfinished] {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
        }
    }
}

/// The browser macOS opens https links with.
func defaultBrowserBundleId() -> String? {
    guard let probe = URL(string: "https://example.com"),
          let appURL = NSWorkspace.shared.urlForApplication(toOpen: probe) else { return nil }
    return Bundle(url: appURL)?.bundleIdentifier
}

/// The on-screen windows, front to back (titles need the Screen Recording permission).
func currentWindows() -> [WindowInfo] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return [] }
    return list.compactMap { w in
        guard let id = w[kCGWindowNumber as String] as? UInt32,
              let pid = w[kCGWindowOwnerPID as String] as? Int32 else { return nil }
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        var bounds = CGRect.zero
        if let dict = w[kCGWindowBounds as String] as? NSDictionary, let b = CGRect(dictionaryRepresentation: dict) { bounds = b }
        return WindowInfo(id: id, pid: pid, layer: layer, title: w[kCGWindowName as String] as? String, bounds: bounds)
    }
}

/// The display that shows the app's front window.
func displayIDFor(pid: pid_t, windows: [WindowInfo]) -> CGDirectDisplayID? {
    guard let front = frontWindow(windows, pid: pid) else { return nil }
    var display: CGDirectDisplayID = 0
    var count: UInt32 = 0
    let center = CGPoint(x: front.bounds.midX, y: front.bounds.midY)
    guard CGGetDisplaysWithPoint(center, 1, &display, &count) == .success, count > 0 else { return nil }
    return display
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
