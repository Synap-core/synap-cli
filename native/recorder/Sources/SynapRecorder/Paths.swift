import AppKit
import CoreGraphics
import Foundation
import RecorderCore

/// Where everything lives.
///
/// - The app's own files (`~/.synap/recorder`, 0700): the single-instance
///   lock, the log and the detailed state `synap record status` reads.
/// - The clips (`clipsRoot`): the capability's `storage` folder when Synap
///   installed the recorder, else `~/.synap/recorder` (an install made before
///   the capability). Under it: recording/, outbox/, buffer/, unfinished/.
/// - The capability's files (`{tools}/screen-recorder/`, the runner's
///   contract): settings.json and locations.json, written by Synap's runner
///   and only read here, and state.json, written here.
struct RecorderPaths {
    let home: URL
    /// The settings file the login item names (`--settings`), when it names one.
    var toolSettingsOverride: URL?
    /// Set from the capability's `storage` setting; nil = the legacy folder.
    var storage: URL?

    var appRoot: URL { home.appendingPathComponent(".synap/recorder") }
    /// `~/.synap/recorder.json`: read ONLY when the capability's settings file
    /// does not exist (a recorder installed by `synap record install` before
    /// the capability). Never once the capability's file exists, even broken.
    var legacySettings: URL { home.appendingPathComponent(".synap/recorder.json") }
    /// `{tools}/screen-recorder/` (`{tools}` = ~/.synap/tools/opt).
    var toolDir: URL { toolSettingsOverride?.deletingLastPathComponent() ?? home.appendingPathComponent(".synap/tools/opt/\(toolCapabilityKey)") }
    var toolSettings: URL { toolSettingsOverride ?? toolDir.appendingPathComponent("settings.json") }
    var toolState: URL { toolDir.appendingPathComponent("state.json") }
    /// Where the clips go (`storeOn`) as the runner wrote it (backend#1680); absent from an older runner.
    var toolLocations: URL { toolDir.appendingPathComponent("locations.json") }

    var clipsRoot: URL { storage ?? appRoot }
    /// Clips being written. Never read by the sender.
    var recording: URL { clipsRoot.appendingPathComponent("recording") }
    /// Finished clips waiting for the sender (mode `all`).
    var outbox: URL { clipsRoot.appendingPathComponent("outbox") }
    /// Finished clips kept only for the last N minutes (mode `buffer`).
    var buffer: URL { clipsRoot.appendingPathComponent("buffer") }
    /// What a crash left half-written: kept, never sent, never deleted by the app.
    var unfinished: URL { clipsRoot.appendingPathComponent("unfinished") }
    var state: URL { appRoot.appendingPathComponent("state.json") }
    /// The sender's last pass (`synap record send` writes it): read to say when clips are not leaving.
    var senderStatus: URL { appRoot.appendingPathComponent("sender.json") }
    var log: URL { appRoot.appendingPathComponent("recorder.log") }
    var lock: URL { appRoot.appendingPathComponent("app.lock") }

    static var current = RecorderPaths(home: FileManager.default.homeDirectoryForCurrentUser)

    /// The app's own folder (always ours to create).
    func ensureAppRoot() {
        let fm = FileManager.default
        try? fm.createDirectory(at: appRoot, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: appRoot.path)
    }

    /// The clip folders inside `clipsRoot`. The storage folder itself is never
    /// created here: Synap's runner made it at install; missing now means its
    /// disk is unplugged, and creating it would fill the Mac's own disk instead.
    /// Returns why the clips cannot be kept, or nil.
    func ensureClipFolders() -> String? {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        if let storage {
            guard fm.fileExists(atPath: storage.path, isDirectory: &isDir), isDir.boolValue else {
                return "the storage folder \(storage.path) is not there (is its disk connected?)"
            }
            // A folder left under /Volumes by an unplugged disk sits on the Mac's own disk: not the disk chosen.
            if let disk = volumeName(of: storage.path) {
                var volume = stat(), root = stat()
                if stat("/Volumes/\(disk)", &volume) != 0 || stat("/", &root) != 0 || volume.st_dev == root.st_dev {
                    return "the disk \(disk) is not connected (the storage folder \(storage.path) is on it)"
                }
            }
        } else {
            ensureAppRoot()
        }
        for dir in [recording, outbox, buffer, unfinished] {
            do {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            } catch {
                return "cannot write in the storage folder \(clipsRoot.path): \(error.localizedDescription)"
            }
        }
        guard fm.isWritableFile(atPath: recording.path) else {
            return "cannot write in the storage folder \(clipsRoot.path)"
        }
        return nil
    }
}

/// The browser macOS opens https links with.
func defaultBrowserBundleId() -> String? {
    guard let probe = URL(string: "https://example.com"),
          let appURL = NSWorkspace.shared.urlForApplication(toOpen: probe) else { return nil }
    return Bundle(url: appURL)?.bundleIdentifier
}

/// The apps macOS can open an https link with (LaunchServices: each app that declares the https scheme), the
/// default browser among them: what `list-apps` tags `browser`, so the settings form offers a window title only there.
func browserBundleIds() -> Set<String> {
    var ids = Set<String>()
    if let probe = URL(string: "https://example.com") {
        for url in NSWorkspace.shared.urlsForApplications(toOpen: probe) {
            if let id = Bundle(url: url)?.bundleIdentifier { ids.insert(id) }
        }
    }
    if let id = defaultBrowserBundleId() { ids.insert(id) }
    return ids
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

/// Writes `{tools}/screen-recorder/state.json`, the runner's contract, atomically (a temporary file renamed
/// over it: the runner never reads half a file). The one writer: the controller, and the copy that cannot
/// start because another holds the lock (main.swift).
@discardableResult
func writeToolStateFile(_ data: Data, paths: RecorderPaths = RecorderPaths.current) -> Bool {
    let fm = FileManager.default
    try? fm.createDirectory(at: paths.toolDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let tmp = paths.toolDir.appendingPathComponent(".state.json.\(ProcessInfo.processInfo.processIdentifier).tmp")
    guard (try? data.write(to: tmp)) != nil else {
        appendLog("cannot write \(paths.toolState.path)")
        return false
    }
    if rename(tmp.path, paths.toolState.path) != 0 {
        appendLog("cannot write \(paths.toolState.path): \(String(cString: strerror(errno)))")
        try? fm.removeItem(at: tmp)
        return false
    }
    return true
}

func appendLog(_ line: String) {
    let paths = RecorderPaths.current
    paths.ensureAppRoot()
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
