import AppKit
import CoreGraphics
import Foundation
import RecorderCore
import ScreenCaptureKit

/// The segment rules:
/// - an app on the list comes to the front → a clip starts (or the paused one
///   of the same app resumes);
/// - the person switches to an app that is not on the list → the clip pauses;
///   `awaySeconds` later, still away from the list, it is closed;
/// - another app of the list comes to the front → the clip is closed and a
///   new one starts for that app (one clip = one app);
/// - a clip is rolled after `maxMinutes` on the wall clock; a window that
///   moves to another display rolls it too;
/// - the screen locks or sleeps → the clip is closed;
/// - Pause (menu or ⌃⌥⌘P) closes the clip and records nothing until Resume.
/// The front app comes from NSWorkspace's activation notification. While a
/// clip is open, a watch every 0.5 s re-reads the windows: a window-title
/// rule ("Gmail") pauses the clip the moment a recorded window stops
/// matching (a tab switch fires no notification) and updates the stream to
/// the matching windows before frames are written again.
///
/// Fails closed: settings that do not parse, no app on the list, Screen
/// Recording not allowed, the outbox at its limit, the storage folder gone,
/// no library to send to (a capability install): nothing is recorded, and
/// the menu AND Synap say why (`{tools}/screen-recorder/state.json`, read by
/// Synap's runner on every check: the computer page shows the reason).
///
/// Settings: the capability's file (`{tools}/screen-recorder/settings.json`,
/// written by Synap's runner) when it exists; else, for a recorder installed
/// before the capability, `~/.synap/recorder.json`. Once the capability's
/// file exists it is the only source, broken or not.
final class Controller {
    enum Phase: String {
        case idle, recording, paused, off
        case needsPermission = "needs-permission"
        case settingsError = "settings-error"
        case diskFull = "disk-full"
        case screenLocked = "screen-locked"
        /// No storage folder, or no library to send to: said in `problem`.
        case blocked
    }

    private var paths = RecorderPaths.current
    /// The capability's settings, when Synap installed the recorder (nil: legacy file).
    private(set) var toolConfig: ToolConfig?
    private var settingsSource: URL?
    private(set) var storageProblem: String?
    private var ruleConflict: String?
    private var senderNote: String?
    private var lastToolState: (state: ToolState, reason: String?)?
    private var toolStateSince = Date()
    private(set) var settings = RecorderSettings()
    private var settingsStamp: Date?
    private(set) var settingsProblem: String?
    private(set) var diskProblem: String?
    private(set) var phase: Phase = .idle
    private var userPaused = false
    private var screenLocked = false
    private var quitting = false
    private var starting = false
    private var refreshing = false
    private var clip: ClipRecorder?
    private var clipRule: AppRule?
    private var clipPid: pid_t = 0
    private var clipAppName: String?
    private var clipWindowIDs: Set<UInt32> = []
    private var awayTimer: Timer?
    private var rollTimer: Timer?
    private var watchTimer: Timer?
    private var settingsTimer: Timer?
    private var lastError: String?
    let device: String = Host.current().localizedName ?? ProcessInfo.processInfo.hostName

    /// Redraws the menu-bar item.
    var onChange: (() -> Void)?

    var currentApp: String? { clip?.app }
    /// The folder "Show clips in Finder" opens.
    var clipsFolder: URL { settings.mode == "buffer" ? paths.buffer : paths.outbox }
    var isUserPaused: Bool { userPaused }

    func boot() {
        paths.ensureAppRoot()
        reloadSettings(force: true)
        storageProblem = paths.ensureClipFolders()
        if storageProblem == nil { sweepRecording() } else { setPhase(.blocked) }
        let ws = NSWorkspace.shared.notificationCenter
        ws.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            self?.frontChanged(to: note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
        }
        for name in [NSWorkspace.screensDidSleepNotification, NSWorkspace.willSleepNotification] {
            ws.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.closeClip(reason: "the screen went to sleep") }
        }
        for name in [NSWorkspace.screensDidWakeNotification, NSWorkspace.didWakeNotification] {
            ws.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.resumeFromFront() }
        }
        let dist = DistributedNotificationCenter.default()
        dist.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.screenLocked = true
            self.closeClip(reason: "the screen locked")
            self.setPhase(.screenLocked)
        }
        dist.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.screenLocked = false
            self.setPhase(.idle)
            self.resumeFromFront()
        }
        settingsTimer = schedule(every: 5) { [weak self] in self?.housekeeping() }
        if !CGPreflightScreenCaptureAccess() {
            // Opens the system prompt once; the person turns the switch on in
            // System Settings › Privacy & Security › Screen Recording.
            CGRequestScreenCaptureAccess()
            setPhase(.needsPermission)
        }
        resumeFromFront()
    }

    // MARK: the person's controls

    func togglePause() {
        userPaused.toggle()
        if userPaused {
            closeClip(reason: "paused by the person")
            setPhase(.off)
        } else {
            setPhase(.idle)
            resumeFromFront()
        }
    }

    /// SIGUSR1 (`synap record keep`): close the clip now so it can be kept,
    /// then go on recording if its app is still in front.
    func rotate() {
        guard clip != nil else { return }
        closeClip(reason: "closed on request") { [weak self] in self?.resumeFromFront() }
    }

    /// SIGTERM / Quit: finish the clip, then exit. No clip starts meanwhile.
    func shutdown(then exit: @escaping () -> Void) {
        quitting = true
        settingsTimer?.invalidate()
        closeClip(reason: "recorder quit") { [weak self] in
            self?.phase = .off
            self?.writeState(running: false, quitting: true)
            exit()
        }
    }

    /// Everything that keeps the recorder from recording, as Synap reads it.
    var conditions: RecorderConditions {
        var c = RecorderConditions()
        c.settingsProblem = settingsProblem
        c.storageProblem = storageProblem
        c.permissionMissing = !CGPreflightScreenCaptureAccess()
        c.noApps = settingsProblem == nil && settings.apps.isEmpty
        c.noLibrary = settingsProblem == nil && toolConfig != nil && toolConfig?.library == nil
        c.noLibraryReason = toolConfig?.libraryNote
        c.diskProblem = diskProblem
        c.userPaused = userPaused
        c.ruleConflict = ruleConflict
        c.senderProblem = senderNote
        return c
    }

    /// What the menu says when nothing records (the same words Synap shows).
    var problem: String? {
        let (state, reason) = toolState(conditions)
        guard state == .stopped, let reason else { return nil }
        return reason.prefix(1).uppercased() + reason.dropFirst()
    }

    // MARK: timers (common modes: they fire while a menu is open too)

    private func schedule(every seconds: TimeInterval, repeats: Bool = true, _ block: @escaping () -> Void) -> Timer {
        let timer = Timer(timeInterval: seconds, repeats: repeats) { _ in block() }
        RunLoop.main.add(timer, forMode: .common)
        return timer
    }

    // MARK: settings, permission and disk (every 5 s)

    private func housekeeping() {
        guard !quitting else { return }
        reloadSettings(force: false)
        checkStorage()
        checkDisk()
        // Screen Recording can be turned on or off in System Settings at any time.
        writeToolState(quitting: false)
        if phase == .needsPermission, CGPreflightScreenCaptureAccess() {
            setPhase(.idle)
            resumeFromFront()
        }
    }

    /// The capability's settings file when it exists, else the legacy one.
    private func readSettings() -> Result<(RecorderSettings, ToolConfig?), SettingsError> {
        let fm = FileManager.default
        if fm.fileExists(atPath: paths.toolSettings.path) {
            guard let data = try? Data(contentsOf: paths.toolSettings) else {
                return .failure(SettingsError("cannot read \(paths.toolSettings.path)"))
            }
            var locations: Data?
            if fm.fileExists(atPath: paths.toolLocations.path) {
                guard let l = try? Data(contentsOf: paths.toolLocations) else {
                    return .failure(SettingsError("cannot read \(paths.toolLocations.path)"))
                }
                locations = l
            }
            return RecorderSettings.parseTool(data, home: paths.home.path, locations: locations).map { ($0.settings, $0) }
        }
        let data = fm.fileExists(atPath: paths.legacySettings.path) ? try? Data(contentsOf: paths.legacySettings) : nil
        return RecorderSettings.parse(data).map { ($0, nil) }
    }

    private func reloadSettings(force: Bool) {
        let fm = FileManager.default
        let source = fm.fileExists(atPath: paths.toolSettings.path) ? paths.toolSettings : paths.legacySettings
        // The locations file changes on its own (the pod made the library): it is read again then too.
        let stamp = [source, paths.toolLocations]
            .compactMap { (try? fm.attributesOfItem(atPath: $0.path)[.modificationDate]) as? Date }
            .max()
        guard force || stamp != settingsStamp || source != settingsSource else { return }
        settingsStamp = stamp
        settingsSource = source
        switch readSettings() {
        case .failure(let error):
            // Fail closed: never the defaults, never the last good list.
            settingsProblem = error.message
            appendLog("settings refused: \(error.message): recording nothing")
            closeClip(reason: "the settings file is not valid")
            setPhase(.settingsError)
        case .success(let (loaded, tool)):
            let wasBroken = settingsProblem != nil
            settingsProblem = nil
            let changed = loaded != settings || tool != toolConfig
            let newStorage = tool.map { URL(fileURLWithPath: $0.storage, isDirectory: true) }
            if newStorage != paths.storage {
                // The clip being written stays where it started; the next one goes to the new folder.
                closeClip(reason: "the storage folder changed")
                paths.storage = newStorage
                storageProblem = paths.ensureClipFolders()
                if let tool { appendLog("storage: \(tool.storage)") }
                if !force { setPhase(storageProblem == nil ? .idle : .blocked) }
            }
            settings = loaded
            toolConfig = tool
            if wasBroken { setPhase(.idle) }
            if (changed || wasBroken) && !force {
                appendLog("settings changed")
                // A clip keeps the settings it started with; an app taken off the list stops now.
                if let rule = clipRule, !settings.apps.contains(rule) { closeClip(reason: "app taken off the list") }
                resumeFromFront()
            }
            writeState()
        }
    }

    /// The storage folder (an external disk can be unplugged at any time).
    private func checkStorage() {
        let problem = paths.ensureClipFolders()
        guard problem != storageProblem else { return }
        storageProblem = problem
        if let problem {
            appendLog("stopped: \(problem)")
            closeClip(reason: "storage folder gone")
            setPhase(.blocked)
        } else {
            setPhase(.idle)
            resumeFromFront()
        }
    }

    private func checkDisk() {
        let fm = FileManager.default
        var bytes: Int64 = 0
        for dir in [paths.outbox, paths.buffer] {
            for file in (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey])) ?? [] {
                bytes += Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            }
        }
        // The free space of the disk that holds the clips (the storage folder's, not always the Mac's own).
        let free = (try? paths.clipsRoot.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
            .volumeAvailableCapacityForImportantUsage
        let reached = limitReached(outboxBytes: bytes, freeBytes: free, maxOutboxGB: settings.maxOutboxGB, minFreeGB: settings.minFreeGB)
        // The clips leaving this Mac: the sender's last word (written by `synap record send`).
        let waiting = ((try? fm.contentsOfDirectory(atPath: paths.outbox.path)) ?? []).filter { $0.hasSuffix(".json") }.count
        senderNote = senderProblem(try? Data(contentsOf: paths.senderStatus), now: Date(), waitingClips: waiting)
        if reached != diskProblem {
            diskProblem = reached
            if let reached {
                appendLog("stopped: \(reached)")
                closeClip(reason: "disk limit")
                setPhase(.diskFull)
            } else {
                setPhase(.idle)
                resumeFromFront()
            }
        }
    }

    // MARK: the front app

    private var canRecord: Bool {
        !userPaused && !quitting && !screenLocked && settingsProblem == nil && diskProblem == nil
            && storageProblem == nil && !(toolConfig != nil && toolConfig?.library == nil)
    }

    private func resumeFromFront() {
        frontChanged(to: NSWorkspace.shared.frontmostApplication)
    }

    private func frontChanged(to app: NSRunningApplication?) {
        guard canRecord else { return }
        guard let app, app.bundleIdentifier != Bundle.main.bundleIdentifier else { return }
        let title = frontWindow(currentWindows(), pid: app.processIdentifier)?.title
        let choice = resolveRule(bundleId: app.bundleIdentifier, rules: settings.apps, defaultBrowser: defaultBrowserBundleId(),
                                 title: title, appName: app.localizedName)
        if choice.conflict != ruleConflict {
            ruleConflict = choice.conflict
            if let conflict = choice.conflict { appendLog(conflict) }
            writeState()
        }
        guard let rule = choice.rule, titleMatches(rule, title: title, appName: app.localizedName) else {
            awayFromList()
            return
        }
        if let clip, clipRule == rule, clipPid == app.processIdentifier {
            // Back to the same app (and window rule) within awaySeconds.
            awayTimer?.invalidate()
            awayTimer = nil
            clip.noteTitle(title)
            if phase == .paused {
                if rule.windowTitle != nil {
                    // Show only the windows that match NOW before frames are written again.
                    refreshFilter(resumeAfter: true)
                } else {
                    clip.resume()
                    setPhase(.recording)
                }
            }
            return
        }
        if clip != nil {
            closeClip(reason: "another app of the list came to the front") { [weak self] in self?.resumeFromFront() }
        } else {
            startClip(app: app, rule: rule, title: title)
        }
    }

    /// Pause (if recording) and start counting the time away; a clip already
    /// paused (its windows were being updated) starts counting too.
    private func awayFromList() {
        guard let clip else { return }
        if phase == .recording {
            clip.pause()
            setPhase(.paused)
        }
        guard phase == .paused, awayTimer == nil else { return }
        awayTimer = schedule(every: max(settings.awaySeconds, 0), repeats: false) { [weak self] in
            self?.closeClip(reason: "away from the list for \(Int(self?.settings.awaySeconds ?? 0)) s")
        }
    }

    /// Every 0.5 s while a clip is open: the windows it may show, and the display.
    private func watch() {
        guard let clip, let rule = clipRule, canRecord else { return }
        let windows = currentWindows()
        let front = NSWorkspace.shared.frontmostApplication
        let inFront = front?.processIdentifier == clipPid
        if phase == .recording, inFront, let display = displayIDFor(pid: clipPid, windows: windows), display != clip.displayID {
            closeClip(reason: "the window moved to another display") { [weak self] in self?.resumeFromFront() }
            return
        }
        guard rule.windowTitle != nil else { return }
        let matching = matchingWindowIDs(windows, pid: clipPid, rule: rule, appName: clipAppName)
        let frontMatches = titleMatches(rule, title: frontWindow(windows, pid: clipPid)?.title, appName: clipAppName)
        switch phase {
        case .recording:
            if !inFront || !frontMatches || matching.isEmpty {
                awayFromList()
            } else if matching != clipWindowIDs {
                // A recorded window left the rule (or a new one joined): no frame is
                // written until the stream shows exactly the matching windows.
                clip.pause()
                setPhase(.paused)
                refreshFilter(resumeAfter: true)
            } else {
                clip.noteTitle(frontWindow(windows, pid: clipPid)?.title)
            }
        case .paused:
            if inFront, frontMatches, let front { frontChanged(to: front) }
        default:
            break
        }
    }

    // MARK: clips

    private func startClip(app: NSRunningApplication, rule: AppRule, title: String?) {
        guard !starting, clip == nil, canRecord else { return }
        guard CGPreflightScreenCaptureAccess() else {
            setPhase(.needsPermission)
            return
        }
        starting = true
        let appName = app.localizedName ?? rule.name ?? rule.bundleId
        let directory = paths.recording
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, error in
            DispatchQueue.main.async {
                self.starting = false
                // Stale by now (the person moved on, a clip started, the recorder
                // stopped): decide again from what is in front.
                guard self.canRecord, self.clip == nil else { return }
                guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
                    self.resumeFromFront()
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
                let nonce = String(format: "%04x", UInt16.random(in: 0...UInt16.max))
                let name = clipName(start: Date(), app: appName, device: self.device, nonce: nonce)
                let recorder = ClipRecorder(
                    name: name, directory: directory, settings: self.settings,
                    app: appName, bundleId: app.bundleIdentifier ?? rule.bundleId, firstTitle: title
                )
                recorder.onReachedMax = { [weak self, weak recorder] in
                    guard let self, let recorder, self.clip === recorder else { return }
                    self.closeClip(reason: "reached \(Int(self.settings.maxMinutes)) min") { [weak self] in self?.resumeFromFront() }
                }
                recorder.onStreamStopped = { [weak self, weak recorder] _ in
                    guard let self, let recorder, self.clip === recorder else { return }
                    self.closeClip(reason: "the stream stopped")
                }
                recorder.onWriterFailed = { [weak self, weak recorder] why in
                    guard let self, let recorder, self.clip === recorder else { return }
                    self.fail("the clip could not be written: \(why)")
                    self.closeClip(reason: "write failed")
                }
                self.clip = recorder
                self.clipRule = rule
                self.clipPid = app.processIdentifier
                self.clipAppName = app.localizedName
                self.clipWindowIDs = picked.windowIDs
                self.lastError = nil
                recorder.start(filter: picked.filter, display: picked.display) { [weak self, weak recorder] error in
                    guard let self, let error else { return }
                    self.fail("cannot start recording \(appName): \(error.localizedDescription)")
                    if let recorder, self.clip === recorder { self.closeClip(reason: "start failed") }
                }
                // The wall clock rolls the clip even when no frame arrives.
                self.rollTimer = self.schedule(every: self.settings.maxMinutes * 60, repeats: false) { [weak self, weak recorder] in
                    guard let self, let recorder, self.clip === recorder else { return }
                    self.closeClip(reason: "reached \(Int(self.settings.maxMinutes)) min") { [weak self] in self?.resumeFromFront() }
                }
                self.watchTimer = self.schedule(every: 0.5) { [weak self] in self?.watch() }
                appendLog("recording \(appName) → \(name).mp4")
                self.setPhase(.recording)
            }
        }
    }

    /// Point the stream at the windows that match now; frames resume only once it does.
    private func refreshFilter(resumeAfter: Bool) {
        guard !refreshing, let app = NSRunningApplication(processIdentifier: clipPid), let rule = clipRule else { return }
        refreshing = true
        let target = clip
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, _ in
            DispatchQueue.main.async {
                guard let target, self.clip === target else {
                    self.refreshing = false
                    return
                }
                guard let content, let picked = self.filter(for: app, rule: rule, in: content) else {
                    self.refreshing = false
                    self.awayFromList()
                    return
                }
                target.update(filter: picked.filter) { ok in
                    self.refreshing = false
                    guard self.clip === target else { return }
                    guard ok else {
                        self.closeClip(reason: "the windows could not be updated")
                        return
                    }
                    self.clipWindowIDs = picked.windowIDs
                    let stillFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == self.clipPid
                    if resumeAfter, self.canRecord, stillFront {
                        self.awayTimer?.invalidate()
                        self.awayTimer = nil
                        target.resume()
                        self.setPhase(.recording)
                    }
                }
            }
        }
    }

    /// The app's windows only (every window of the app, or those whose title
    /// matches the rule), on the display that shows its front window.
    private func filter(for app: NSRunningApplication, rule: AppRule, in content: SCShareableContent)
        -> (filter: SCContentFilter, display: SCDisplay, windowIDs: Set<UInt32>)? {
        let pid = app.processIdentifier
        let windows = content.windows.filter { $0.owningApplication?.processID == pid && $0.windowLayer == 0 }
        guard !windows.isEmpty else { return nil }
        let wanted = displayIDFor(pid: pid, windows: currentWindows())
        guard let display = content.displays.first(where: { $0.displayID == wanted }) ?? content.displays.first else { return nil }
        if rule.windowTitle != nil {
            let matching = windows.filter { titleMatches(rule, title: $0.title, appName: app.localizedName) }
            guard !matching.isEmpty else { return nil }
            return (SCContentFilter(display: display, including: matching), display, Set(matching.map(\.windowID)))
        }
        guard let running = content.applications.first(where: { $0.processID == pid }) else { return nil }
        return (SCContentFilter(display: display, including: [running], exceptingWindows: []), display, Set(windows.map(\.windowID)))
    }

    private func closeClip(reason: String, then: (() -> Void)? = nil) {
        awayTimer?.invalidate()
        awayTimer = nil
        rollTimer?.invalidate()
        rollTimer = nil
        watchTimer?.invalidate()
        watchTimer = nil
        guard let clip else {
            then?()
            return
        }
        self.clip = nil
        clipRule = nil
        clipPid = 0
        clipAppName = nil
        clipWindowIDs = []
        if phase == .recording || phase == .paused { phase = .idle }
        let mode = settings.mode
        // Where the clip goes is decided now: the storage folder may change before it is finished.
        let target = mode == "buffer" ? paths.buffer : paths.outbox
        let recordingDir = paths.recording
        clip.finish(device: device) { [weak self] info in
            guard let self else { return }
            if let info {
                self.deliver(info: info, video: clip.fileURL, target: target, recordingDir: recordingDir)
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
    /// once BOTH are there, and a rename in one folder tree is atomic. A name
    /// already taken is never overwritten: the clip goes to `unfinished/`.
    private func deliver(info: ClipInfo, video: URL, target: URL, recordingDir: URL) {
        let fm = FileManager.default
        let finalVideo = target.appendingPathComponent("\(info.name).mp4")
        let finalSidecar = target.appendingPathComponent("\(info.name).json")
        let sidecar = recordingDir.appendingPathComponent("\(info.name).json")
        do {
            let data = try JSONSerialization.data(withJSONObject: info.json(), options: [.prettyPrinted, .sortedKeys])
            try data.write(to: sidecar)
            if fm.fileExists(atPath: finalVideo.path) || fm.fileExists(atPath: finalSidecar.path) {
                throw RecorderError.writer("\(info.name) exists already in \(target.lastPathComponent)")
            }
            try fm.moveItem(at: video, to: finalVideo)
            try fm.moveItem(at: sidecar, to: finalSidecar)
        } catch {
            fail("cannot move \(info.name) to \(target.lastPathComponent): \(error.localizedDescription); kept in recording/")
        }
    }

    /// At launch (this copy holds the single-instance lock, so nothing else
    /// writes here): a finished clip that failed to move (video AND info
    /// file) goes to the outbox; anything else a crash left is kept in
    /// `unfinished/`. Nothing is deleted.
    private func sweepRecording() {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: paths.recording, includingPropertiesForKeys: nil) else { return }
        let names = Set(files.map { $0.deletingPathExtension().lastPathComponent })
        for name in names {
            let video = paths.recording.appendingPathComponent("\(name).mp4")
            let sidecar = paths.recording.appendingPathComponent("\(name).json")
            let finished = fm.fileExists(atPath: video.path) && fm.fileExists(atPath: sidecar.path)
            let target = finished ? paths.outbox : paths.unfinished
            for file in files where file.deletingPathExtension().lastPathComponent == name {
                let dest = target.appendingPathComponent(file.lastPathComponent)
                if fm.fileExists(atPath: dest.path) {
                    appendLog("kept \(file.lastPathComponent) in recording/: \(dest.path) exists")
                    continue
                }
                do {
                    try fm.moveItem(at: file, to: dest)
                    appendLog("\(finished ? "sent on" : "kept unfinished"): \(file.lastPathComponent) → \(target.lastPathComponent)/")
                } catch {
                    appendLog("cannot move \(file.lastPathComponent): \(error.localizedDescription)")
                }
            }
        }
    }

    private func fail(_ message: String) {
        appendLog(message)
        lastError = message
        writeState()
        onChange?()
    }

    private func setPhase(_ next: Phase) {
        phase = next
        writeState()
        onChange?()
    }

    // MARK: state for `synap record status`

    func writeState(running: Bool = true, quitting: Bool = false) {
        writeToolState(quitting: quitting)
        let iso = ISO8601DateFormatter()
        var state: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "running": running,
            "version": recorderVersion,
            "phase": phase.rawValue,
            "mode": settings.mode,
            "device": device,
            "permission": CGPreflightScreenCaptureAccess() ? "granted" : "missing",
            "clipsRoot": paths.clipsRoot.path,
            "settingsFile": (settingsSource ?? paths.legacySettings).path,
            "updatedAt": iso.string(from: Date()),
        ]
        if let clip {
            state["app"] = clip.app
            state["bundleId"] = clip.bundleId
            state["clip"] = clip.name
            state["clipStartedAt"] = iso.string(from: clip.startedAt)
        }
        if let problem { state["problem"] = problem }
        if let lastError { state["lastError"] = lastError }
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.prettyPrinted, .sortedKeys]) else { return }
        let tmp = paths.state.appendingPathExtension("tmp")
        guard (try? data.write(to: tmp)) != nil else { return }
        if (try? FileManager.default.replaceItemAt(paths.state, withItemAt: tmp)) == nil {
            try? FileManager.default.moveItem(at: tmp, to: paths.state)
        }
    }

    /// `{tools}/screen-recorder/state.json`, the runner's contract: written
    /// only for a capability install, only when the state or its reason
    /// changes (`since` = when it did), atomically (a temporary file renamed
    /// over it: the runner never reads half a file).
    private func writeToolState(quitting: Bool) {
        guard toolConfig != nil || FileManager.default.fileExists(atPath: paths.toolSettings.path) else { return }
        var (state, reason) = toolState(conditions)
        if quitting, state == .running { (state, reason) = (.stopped, "Synap Recorder quit (it starts again at the next login)") }
        if let last = lastToolState, last.state == state, last.reason == reason { return }
        if lastToolState == nil || lastToolState?.state != state || lastToolState?.reason != reason { toolStateSince = Date() }
        lastToolState = (state, reason)
        let data = toolStateJSON(state: state, reason: reason, since: toolStateSince)
        let fm = FileManager.default
        try? fm.createDirectory(at: paths.toolDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmp = paths.toolDir.appendingPathComponent(".state.json.\(ProcessInfo.processInfo.processIdentifier).tmp")
        guard (try? data.write(to: tmp)) != nil else {
            appendLog("cannot write \(paths.toolState.path)")
            return
        }
        if rename(tmp.path, paths.toolState.path) != 0 {
            appendLog("cannot write \(paths.toolState.path): \(String(cString: strerror(errno)))")
            try? fm.removeItem(at: tmp)
        }
    }
}
