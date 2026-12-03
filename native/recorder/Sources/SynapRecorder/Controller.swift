import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

/// The segment rules (plan e9fd2134, L1):
/// - an app on the list comes to the front → a clip starts (or the paused one
///   of the same app resumes);
/// - the person switches to an app that is not on the list → the clip pauses;
///   `idleSeconds` later, still away, it is closed;
/// - another app of the list comes to the front → the clip is closed and a
///   new one starts for that app (one clip = one app);
/// - a clip reaching `maxMinutes` is closed and the next one starts at once;
/// - Pause (menu or ⌃⌥⌘P) closes the clip and records nothing until Resume.
/// The front app comes from NSWorkspace's activation notification, never a
/// poll. A rule with a window title ("Gmail") also re-reads the front
/// window's title every 3 s while its app is in front: switching tabs fires
/// no notification.
final class Controller {
    enum Phase: String { case idle, recording, paused, off, needsPermission = "needs-permission" }

    private let paths = RecorderPaths.current
    private(set) var settings = RecorderSettings()
    private var settingsStamp: Date?
    private(set) var phase: Phase = .idle
    private var userPaused = false
    private var clip: ClipRecorder?
    private var clipRule: AppRule?
    private var clipPid: pid_t = 0
    private var idleTimer: Timer?
    private var titleTimer: Timer?
    private var settingsTimer: Timer?
    private var starting = false
    private var quitting = false
    private var lastError: String?
    let device: String = Host.current().localizedName ?? ProcessInfo.processInfo.hostName

    /// Redraws the menu-bar item.
    var onChange: (() -> Void)?

    var currentApp: String? { clip?.app }

    func boot() {
        paths.ensure()
        sweepUnfinished()
        reloadSettings(force: true)
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            self?.frontChanged(to: app)
        }
        settingsTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            guard let self, !self.quitting else { return }
            self.reloadSettings(force: false)
            // Screen Recording turned on in System Settings meanwhile.
            if self.phase == .needsPermission, CGPreflightScreenCaptureAccess() {
                self.phase = .idle
                self.frontChanged(to: NSWorkspace.shared.frontmostApplication)
            }
        }
        if !CGPreflightScreenCaptureAccess() {
            // Opens the system prompt once; the person turns the switch on in
            // System Settings › Privacy & Security › Screen Recording.
            CGRequestScreenCaptureAccess()
            phase = .needsPermission
            writeState()
            onChange?()
        }
        frontChanged(to: NSWorkspace.shared.frontmostApplication)
    }

    // MARK: the person's controls

    func togglePause() {
        userPaused.toggle()
        if userPaused {
            closeClip(reason: "paused by the person")
            phase = .off
        } else {
            phase = .idle
            frontChanged(to: NSWorkspace.shared.frontmostApplication)
        }
        writeState()
        onChange?()
    }

    var isUserPaused: Bool { userPaused }

    /// SIGUSR1 (`synap record keep`): close the clip now so it can be kept,
    /// then go on recording if its app is still in front.
    func rotate() {
        guard clip != nil else { return }
        closeClip(reason: "closed on request") { [weak self] in
            self?.frontChanged(to: NSWorkspace.shared.frontmostApplication)
        }
    }

    /// SIGTERM / Quit: finish the clip, then exit. No clip starts meanwhile.
    func shutdown(then exit: @escaping () -> Void) {
        quitting = true
        settingsTimer?.invalidate()
        idleTimer?.invalidate()
        titleTimer?.invalidate()
        guard clip != nil else {
            phase = .off
            writeState(running: false)
            exit()
            return
        }
        closeClip(reason: "recorder quit") { [weak self] in
            self?.phase = .off
            self?.writeState(running: false)
            exit()
        }
    }

    // MARK: settings

    private func reloadSettings(force: Bool) {
        let stamp = (try? FileManager.default.attributesOfItem(atPath: paths.settings.path)[.modificationDate]) as? Date
        guard force || stamp != settingsStamp else { return }
        settingsStamp = stamp
        let (loaded, warning) = RecorderSettings.load(from: paths.settings)
        if let warning { appendLog(warning); lastError = warning }
        let changed = loaded != settings
        settings = loaded
        if changed, !force {
            appendLog("settings changed")
            // A clip keeps the settings it started with; the next one takes
            // the new ones. An app taken off the list stops now.
            if let rule = clipRule, !settings.apps.contains(rule) {
                closeClip(reason: "app taken off the list")
            }
            frontChanged(to: NSWorkspace.shared.frontmostApplication)
        }
        writeState()
    }

    // MARK: the front app

    private func frontChanged(to app: NSRunningApplication?) {
        guard !userPaused, !quitting else { return }
        guard let app, app.bundleIdentifier != Bundle.main.bundleIdentifier else { return }
        let rule = ruleFor(app, in: settings.apps)
        titleTimer?.invalidate()
        titleTimer = nil
        if let rule, rule.windowTitle != nil {
            titleTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
                self?.titleTick(app: app, rule: rule)
            }
        }
        let title = frontWindowTitle(pid: app.processIdentifier)
        guard let rule, titleMatches(rule, title) else {
            awayFromList()
            return
        }
        if let clip, clipRule == rule, clipPid == app.processIdentifier {
            // Back to the same app (and window rule) within idleSeconds.
            idleTimer?.invalidate()
            idleTimer = nil
            clip.noteTitle(title)
            if phase == .paused {
                clip.resume()
                if rule.windowTitle != nil { refreshFilter(app: app, rule: rule) }
                phase = .recording
                writeState()
                onChange?()
            }
            return
        }
        if clip != nil {
            closeClip(reason: "another app of the list came to the front") { [weak self] in
                self?.startClip(app: app, rule: rule, title: title)
            }
        } else {
            startClip(app: app, rule: rule, title: title)
        }
    }

    private func titleTick(app: NSRunningApplication, rule: AppRule) {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { return }
        let title = frontWindowTitle(pid: app.processIdentifier)
        let matches = titleMatches(rule, title)
        if matches, clip == nil || phase == .paused {
            frontChanged(to: app)
        } else if matches {
            clip?.noteTitle(title)
        } else if phase == .recording {
            awayFromList()
        }
    }

    private func awayFromList() {
        guard let clip, phase == .recording else { return }
        clip.pause()
        phase = .paused
        idleTimer?.invalidate()
        idleTimer = Timer.scheduledTimer(withTimeInterval: max(settings.idleSeconds, 0), repeats: false) { [weak self] _ in
            self?.closeClip(reason: "away for \(Int(self?.settings.idleSeconds ?? 0)) s")
        }
        writeState()
        onChange?()
    }

    // MARK: clips

    private func startClip(app: NSRunningApplication, rule: AppRule, title: String?) {
        guard !starting else { return }
        guard CGPreflightScreenCaptureAccess() else {
            phase = .needsPermission
            writeState()
            onChange?()
            return
        }
        starting = true
        let appName = app.localizedName ?? rule.name ?? rule.bundleId
        let directory = paths.recording
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, error in
            DispatchQueue.main.async {
                self.starting = false
                // Stale by now (the person moved on, a clip started, the app is quitting):
                // decide again from what is in front.
                guard !self.quitting, self.clip == nil else { return }
                guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
                    self.frontChanged(to: NSWorkspace.shared.frontmostApplication)
                    return
                }
                guard let content else {
                    self.fail("cannot list the screen's windows: \(error?.localizedDescription ?? "no answer")")
                    return
                }
                guard let picked = self.filter(for: app, rule: rule, in: content) else {
                    self.fail("no window of \(appName) to record")
                    return
                }
                let (filter, display) = picked
                let name = clipName(start: Date(), app: appName, device: self.device)
                let recorder = ClipRecorder(
                    name: name, directory: directory, settings: self.settings,
                    app: appName, bundleId: app.bundleIdentifier ?? rule.bundleId, firstTitle: title
                )
                recorder.onReachedMax = { [weak self, weak recorder] in
                    guard let self, let recorder, self.clip === recorder else { return }
                    self.closeClip(reason: "reached \(Int(self.settings.maxMinutes)) min") { [weak self] in
                        self?.frontChanged(to: NSWorkspace.shared.frontmostApplication)
                    }
                }
                recorder.onStreamStopped = { [weak self, weak recorder] _ in
                    guard let self, let recorder, self.clip === recorder else { return }
                    self.closeClip(reason: "the stream stopped")
                }
                self.clip = recorder
                self.clipRule = rule
                self.clipPid = app.processIdentifier
                self.phase = .recording
                self.lastError = nil
                recorder.start(filter: filter, display: display) { [weak self, weak recorder] error in
                    guard let self, let error else { return }
                    self.fail("cannot start recording \(appName): \(error.localizedDescription)")
                    // Only this clip: a newer one may have started meanwhile.
                    if let recorder, self.clip === recorder { self.closeClip(reason: "start failed") }
                }
                appendLog("recording \(appName) → \(name).mp4")
                self.writeState()
                self.onChange?()
            }
        }
    }

    /// A clip left in recording/ by a crash or a kill has no index (moov):
    /// it cannot be played or sent. Remove it, and say so in the log.
    private func sweepUnfinished() {
        let fm = FileManager.default
        guard let leftovers = try? fm.contentsOfDirectory(at: paths.recording, includingPropertiesForKeys: nil) else { return }
        for file in leftovers {
            appendLog("removing an unfinished clip left by an earlier run: \(file.lastPathComponent)")
            try? fm.removeItem(at: file)
        }
    }

    private func refreshFilter(app: NSRunningApplication, rule: AppRule) {
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, _ in
            DispatchQueue.main.async {
                guard let content, let picked = self.filter(for: app, rule: rule, in: content) else { return }
                self.clip?.update(filter: picked.0)
            }
        }
    }

    /// The app's windows only (every window of the app, or those whose title
    /// matches the rule), on the display that shows its front window.
    private func filter(for app: NSRunningApplication, rule: AppRule, in content: SCShareableContent) -> (SCContentFilter, SCDisplay)? {
        let pid = app.processIdentifier
        let windows = content.windows.filter { $0.owningApplication?.processID == pid && $0.windowLayer == 0 }
        guard !windows.isEmpty else { return nil }
        let display = displayFor(pid: pid, in: content.displays) ?? content.displays.first
        guard let display else { return nil }
        if let wanted = rule.windowTitle {
            let matching = windows.filter { ($0.title ?? "").localizedCaseInsensitiveContains(wanted) }
            guard !matching.isEmpty else { return nil }
            return (SCContentFilter(display: display, including: matching), display)
        }
        guard let running = content.applications.first(where: { $0.processID == pid }) else { return nil }
        return (SCContentFilter(display: display, including: [running], exceptingWindows: []), display)
    }

    private func closeClip(reason: String, then: (() -> Void)? = nil) {
        idleTimer?.invalidate()
        idleTimer = nil
        guard let clip else {
            then?()
            return
        }
        self.clip = nil
        self.clipRule = nil
        self.clipPid = 0
        if phase == .recording || phase == .paused { phase = .idle }
        let mode = settings.mode
        clip.finish(device: device) { [weak self] info in
            guard let self else { return }
            if let info {
                self.deliver(clip: clip, info: info, mode: mode)
                appendLog("closed \(info.name) (\(reason)): \(info.durationMs / 1000) s, \(info.bytes) bytes")
            } else {
                appendLog("dropped an empty clip (\(reason))")
            }
            self.writeState()
            self.onChange?()
            then?()
        }
        writeState()
        onChange?()
    }

    /// Move the finished clip into the outbox (or the buffer): the video
    /// first, then its info file. The sender treats a clip as finished only
    /// once BOTH are there, and a rename in one folder tree is atomic.
    private func deliver(clip: ClipRecorder, info: ClipInfo, mode: String) {
        let target = mode == "buffer" ? paths.buffer : paths.outbox
        let video = target.appendingPathComponent("\(info.name).mp4")
        let sidecar = target.appendingPathComponent("\(info.name).json")
        let tmpSidecar = paths.recording.appendingPathComponent("\(info.name).json")
        do {
            let data = try JSONSerialization.data(withJSONObject: info.json(), options: [.prettyPrinted, .sortedKeys])
            try data.write(to: tmpSidecar)
            try FileManager.default.moveItem(at: clip.fileURL, to: video)
            try FileManager.default.moveItem(at: tmpSidecar, to: sidecar)
        } catch {
            fail("cannot move \(info.name) to \(target.lastPathComponent): \(error.localizedDescription)")
        }
    }

    private func fail(_ message: String) {
        appendLog(message)
        lastError = message
        writeState()
        onChange?()
    }

    // MARK: state for `synap record status`

    func writeState(running: Bool = true) {
        let iso = ISO8601DateFormatter()
        var state: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "running": running,
            "version": recorderVersion,
            "phase": phase.rawValue,
            "mode": settings.mode,
            "device": device,
            "permission": CGPreflightScreenCaptureAccess() ? "granted" : "missing",
            "updatedAt": iso.string(from: Date()),
        ]
        if let clip {
            state["app"] = clip.app
            state["bundleId"] = clip.bundleId
            state["clip"] = clip.name
            state["clipStartedAt"] = iso.string(from: clip.startedAt)
        }
        if let lastError { state["lastError"] = lastError }
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.prettyPrinted, .sortedKeys]) {
            let tmp = paths.state.appendingPathExtension("tmp")
            if (try? data.write(to: tmp)) != nil {
                _ = try? FileManager.default.replaceItemAt(paths.state, withItemAt: tmp)
                if !FileManager.default.fileExists(atPath: paths.state.path) {
                    try? FileManager.default.moveItem(at: tmp, to: paths.state)
                }
            }
        }
    }
}

// MARK: window helpers (CGWindowList lists windows front to back)

func frontWindowTitle(pid: pid_t) -> String? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return nil }
    for w in list {
        guard (w[kCGWindowOwnerPID as String] as? Int32) == pid,
              (w[kCGWindowLayer as String] as? Int) == 0 else { continue }
        return w[kCGWindowName as String] as? String
    }
    return nil
}

func displayFor(pid: pid_t, in displays: [SCDisplay]) -> SCDisplay? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return nil }
    for w in list {
        guard (w[kCGWindowOwnerPID as String] as? Int32) == pid,
              (w[kCGWindowLayer as String] as? Int) == 0,
              let boundsDict = w[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: boundsDict) else { continue }
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        return displays.first { $0.frame.contains(center) }
    }
    return nil
}

func titleMatches(_ rule: AppRule, _ title: String?) -> Bool {
    guard let wanted = rule.windowTitle else { return true }
    return (title ?? "").localizedCaseInsensitiveContains(wanted)
}

/// `20261203T182011Z_claude_macbook-pro`: sortable, and only the characters
/// the CLI's path check accepts (`isSafeClipName`).
func clipName(start: Date, app: String, device: String) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
    return "\(f.string(from: start))_\(slug(app))_\(slug(device))"
}

func slug(_ text: String) -> String {
    let lowered = text.lowercased().folding(options: .diacriticInsensitive, locale: nil)
    var out = ""
    for ch in lowered.unicodeScalars {
        if CharacterSet.alphanumerics.contains(ch) && ch.isASCII { out.unicodeScalars.append(ch) }
        else if !out.hasSuffix("-") { out.append("-") }
    }
    let trimmed = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    return trimmed.isEmpty ? "app" : String(trimmed.prefix(40))
}
