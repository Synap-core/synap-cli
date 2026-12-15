import CoreGraphics
import Foundation

// The recorder's privacy-critical rules, pure (no AppKit, no ScreenCaptureKit)
// so `swift test` proves them: which app is recorded, which of its windows,
// what the settings file may say. The app (Sources/SynapRecorder) feeds them
// what macOS reports.

/// One app the person chose. `bundleId` "default-browser" means the browser
/// macOS opens https links with.
public struct AppRule: Equatable {
    public var bundleId: String
    public var name: String?
    /// When set, only the app's windows whose title matches (`titleMatches`)
    /// are recorded, and only while such a window is in front.
    public var windowTitle: String?

    public init(bundleId: String, name: String? = nil, windowTitle: String? = nil) {
        self.bundleId = bundleId
        self.name = name
        self.windowTitle = windowTitle
    }
}

/// `~/.synap/recorder.json` as the recorder reads it. The CLI writes it,
/// validated (`src/lib/recorder/settings.ts`, the one schema).
public struct RecorderSettings: Equatable {
    public var mode = "all"            // "all" | "buffer"
    public var bufferMinutes = 30.0
    /// Empty until the person adds apps: nothing is recorded by default.
    public var apps: [AppRule] = []
    /// Away from the apps of the list this long: the clip closes.
    public var awaySeconds = 120.0
    public var maxMinutes = 10.0
    public var fps = 30
    public var maxHeight = 1080
    public var codec = "h264"          // "h264" | "hevc"
    public var mic = false
    public var maxOutboxGB = 20.0
    public var minFreeGB = 5.0

    public init() {}

    /// The settings a file holds. No file: the defaults (which record no
    /// app). A file that does not parse, or a value of the wrong type or out
    /// of range: a FAILURE, never the defaults: the recorder then records
    /// nothing and says why in its menu.
    public static func parse(_ data: Data?) -> Result<RecorderSettings, SettingsError> {
        var s = RecorderSettings()
        guard let data else { return .success(s) }
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return .failure(SettingsError("the settings file is not a JSON object"))
        }
        do {
            if let v = root["mode"] {
                guard let m = v as? String, m == "all" || m == "buffer" else { throw SettingsError("mode must be all or buffer") }
                s.mode = m
            }
            if let v = try number(root["bufferMinutes"], "bufferMinutes", 0.01...1440) { s.bufferMinutes = v }
            if let v = root["apps"] {
                guard let list = v as? [[String: Any]] else { throw SettingsError("apps must be a list of apps") }
                s.apps = try list.map { item in
                    guard let id = item["bundleId"] as? String, !id.isEmpty else { throw SettingsError("an app has no bundleId") }
                    let title = (item["windowTitle"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                    return AppRule(bundleId: id, name: item["name"] as? String, windowTitle: title)
                }
            }
            if let v = root["segment"] {
                guard let seg = v as? [String: Any] else { throw SettingsError("segment must be an object") }
                if let x = try number(seg["awaySeconds"], "segment.awaySeconds", 0...3600) { s.awaySeconds = x }
                if let x = try number(seg["maxMinutes"], "segment.maxMinutes", 0.01...120) { s.maxMinutes = x }
            }
            if let v = root["video"] {
                guard let video = v as? [String: Any] else { throw SettingsError("video must be an object") }
                if let x = try number(video["fps"], "video.fps", 1...60) { s.fps = Int(x) }
                if let x = try number(video["maxHeight"], "video.maxHeight", 240...4320) { s.maxHeight = Int(x) }
                if let c = video["codec"] {
                    guard let codec = c as? String, codec == "h264" || codec == "hevc" else { throw SettingsError("video.codec must be h264 or hevc") }
                    s.codec = codec
                }
            }
            if let v = root["audio"] {
                guard let audio = v as? [String: Any] else { throw SettingsError("audio must be an object") }
                if let m = audio["mic"] {
                    guard let n = m as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { throw SettingsError("audio.mic must be true or false") }
                    s.mic = n.boolValue
                }
            }
            if let v = root["limits"] {
                guard let limits = v as? [String: Any] else { throw SettingsError("limits must be an object") }
                if let x = try number(limits["maxOutboxGB"], "limits.maxOutboxGB", 0.001...10_000) { s.maxOutboxGB = x }
                if let x = try number(limits["minFreeGB"], "limits.minFreeGB", 0...10_000) { s.minFreeGB = x }
            }
        } catch let error as SettingsError {
            return .failure(error)
        } catch {
            return .failure(SettingsError("\(error)"))
        }
        return .success(s)
    }

    private static func number(_ value: Any?, _ name: String, _ range: ClosedRange<Double>) throws -> Double? {
        guard let value else { return nil }
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else {
            throw SettingsError("\(name) must be a number")
        }
        let d = n.doubleValue
        guard range.contains(d) else { throw SettingsError("\(name) must be between \(range.lowerBound) and \(range.upperBound)") }
        return d
    }
}

public struct SettingsError: Error, Equatable, CustomStringConvertible {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

/// The rule that matches an app by its bundle id, if any.
public func ruleFor(bundleId: String?, rules: [AppRule], defaultBrowser: String?) -> AppRule? {
    guard let id = bundleId, !id.isEmpty else { return nil }
    return rules.first { rule in
        if rule.bundleId == "default-browser" { return defaultBrowser != nil && defaultBrowser == id }
        return rule.bundleId == id
    }
}

private let separators = [" - ", " – ", " — ", " | "]

/// A window title rule matches when the title ENDS with the text after a
/// separator (" - Gmail", " – Gmail", " — Gmail", " | Gmail"), or IS the text,
/// case-insensitive, once the browser's own name some browsers add at the end
/// (" — Zen Browser") is set aside. Gmail's "Inbox (3) - me@gmail.com - Gmail"
/// matches; a page that only mentions Gmail ("Gmail tips - My blog") does not.
/// A rule with no title matches every window.
public func titleMatches(_ rule: AppRule, title: String?, appName: String?) -> Bool {
    guard let wanted = rule.windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !wanted.isEmpty else {
        return true
    }
    guard var t = title?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !t.isEmpty else { return false }
    // The LAST separator of any kind: when what follows it names the app, it is the browser's own name.
    if let app = appName?.lowercased(), !app.isEmpty,
       let last = separators.compactMap({ t.range(of: $0, options: .backwards) }).max(by: { $0.lowerBound < $1.lowerBound }),
       t[last.upperBound...].contains(app) {
        t = String(t[..<last.lowerBound])
    }
    if t == wanted { return true }
    return separators.contains { t.hasSuffix($0 + wanted) }
}

/// One on-screen window as CGWindowListCopyWindowInfo reports it, front to back.
public struct WindowInfo: Equatable {
    public var id: UInt32
    public var pid: Int32
    public var layer: Int
    public var title: String?
    public var bounds: CGRect

    public init(id: UInt32, pid: Int32, layer: Int, title: String?, bounds: CGRect) {
        self.id = id
        self.pid = pid
        self.layer = layer
        self.title = title
        self.bounds = bounds
    }
}

/// The app's front window (the list is front to back; layer 0 = normal windows).
public func frontWindow(_ windows: [WindowInfo], pid: Int32) -> WindowInfo? {
    windows.first { $0.pid == pid && $0.layer == 0 }
}

/// The ids of the app's windows the rule lets the recorder see.
public func matchingWindowIDs(_ windows: [WindowInfo], pid: Int32, rule: AppRule, appName: String?) -> Set<UInt32> {
    Set(windows.filter { $0.pid == pid && $0.layer == 0 && titleMatches(rule, title: $0.title, appName: appName) }.map(\.id))
}

/// Why the recorder must stop, or nil: the clips waiting on this Mac reached
/// the cap, or the disk is nearly full. An unknown free space never blocks.
public func limitReached(outboxBytes: Int64, freeBytes: Int64?, maxOutboxGB: Double, minFreeGB: Double) -> String? {
    let gb = 1_073_741_824.0
    if Double(outboxBytes) >= maxOutboxGB * gb {
        return String(format: "%.1f GB of clips wait on this Mac (limit %.0f GB): send them, or raise limits.maxOutboxGB", Double(outboxBytes) / gb, maxOutboxGB)
    }
    if let free = freeBytes, Double(free) < minFreeGB * gb {
        return String(format: "only %.1f GB free on this Mac (keeps %.0f GB free)", Double(free) / gb, minFreeGB)
    }
    return nil
}

/// `20261203T182011123Z_9f3a_claude_macbook-pro`: sortable, unique (ms and a
/// random part), and only the characters the CLI's path check accepts
/// (`isSafeClipName`: letters, digits, `_`, `-`).
public func clipName(start: Date, app: String, device: String, nonce: String) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = "yyyyMMdd'T'HHmmssSSS'Z'"
    return "\(f.string(from: start))_\(slug(nonce))_\(slug(app))_\(slug(device))"
}

public func slug(_ text: String) -> String {
    let lowered = text.lowercased().folding(options: .diacriticInsensitive, locale: nil)
    var out = ""
    for ch in lowered.unicodeScalars {
        if ch.isASCII && CharacterSet.alphanumerics.contains(ch) {
            out.unicodeScalars.append(ch)
        } else if !out.hasSuffix("-") {
            out.append("-")
        }
    }
    let trimmed = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    return trimmed.isEmpty ? "app" : String(trimmed.prefix(40))
}

// MARK: - The capability's files (Synap's runner contract, synap-cli#136)

/// What the capability's settings file says, mapped to the recorder: the
/// runner writes `{tools}/screen-recorder/settings.json` as
/// `{"version": <n>, "values": {<key>: <value>}}` from the settings the person
/// approved in Synap (the manifest's `settings` block, catalog
/// `screen-recorder.capability.json`). The recorder only reads it.
public struct ToolConfig: Equatable {
    public var settings: RecorderSettings
    /// Where this Mac keeps its clips (the `storage` folder setting), `~` expanded.
    public var storage: String
    /// The id of the library the clips are sent to: the one the pod keeps at the
    /// `storeOn` location (locations.json, backend#1680), else an older
    /// manifest's `library` setting; nil when there is none yet.
    public var library: String?
    public var version: Int
    /// Why there is no library when one was named but could not be used (a `libraryId` that is not a UUID).
    public var libraryNote: String? = nil
}

/// `keepFreeGB` in GB, by the settings version: GB in version 1, a size in bytes from
/// version 2 (decimal GB, as the pod's size units are). The CLI's `keepFreeGBOf`; both
/// suites read Tests/RecorderCoreTests/keep-free.cases.json.
public func keepFreeGB(_ value: Double, version: Int) -> Double {
    version >= 2 ? value / 1e9 : value
}

/// The capability's key: `{tools}/<key>/` and the login item `live.synap.tool.<key>`.
public let toolCapabilityKey = "screen-recorder"

/// `~/x` and `{home}/x` → `<home>/x` (the contract's `expandHome`). Anything else is kept as given.
public func expandHome(_ path: String, home: String) -> String {
    if path == "~" || path == "{home}" { return home }
    if path.hasPrefix("~/") { return home + String(path.dropFirst(1)) }
    if path.hasPrefix("{home}/") { return home + String(path.dropFirst("{home}".count)) }
    return path
}

private let uuidPattern = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"

extension RecorderSettings {
    /// The runner's settings file. Fails closed like `parse`: a file that is
    /// not `{version, values}`, a value of the wrong type or out of range, a
    /// storage folder that is missing or not absolute is a FAILURE, never the
    /// defaults. Keys the recorder does not know are ignored (a newer manifest).
    ///
    /// values: apps [bundle id | "default-browser"], windowTitles [{app, title}]
    /// (narrows that app to its windows so titled), storage (folder), library
    /// (a library id, an older manifest), mode (all | buffer), bufferMinutes,
    /// keepFreeGB (GB up to 10,000; above, a size in bytes: a newer manifest
    /// declares it a `size`), fps, maxHeight.
    ///
    /// From settings version 3 (`appsListFromVersion`), `apps` is ONE list of
    /// {app, titleEndsWith?} (a bare string is {app}) and `windowTitles` is gone
    /// (`rulesFromAppList`); up to version 2 it reads as above.
    ///
    /// `locations`: the runner's `locations.json` beside it, when there is one
    /// (`{"storeOn": {computerId, path, libraryId, ...}}`): its `storeOn`
    /// library wins over `library`. One that cannot be read is a FAILURE.
    public static func parseTool(_ data: Data, home: String, locations: Data? = nil) -> Result<ToolConfig, SettingsError> {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return .failure(SettingsError("the capability's settings file is not a JSON object"))
        }
        guard let v = root["version"] as? NSNumber, CFGetTypeID(v) != CFBooleanGetTypeID(),
              v.doubleValue == v.doubleValue.rounded(), v.intValue >= 1 else {
            return .failure(SettingsError("the settings file has no version"))
        }
        guard let values = root["values"] as? [String: Any] else {
            return .failure(SettingsError("the settings file has no values"))
        }
        var s = RecorderSettings()
        do {
            guard let rawStorage = values["storage"] as? String, !rawStorage.isEmpty else {
                throw SettingsError("no storage folder is set")
            }
            let storage = expandHome(rawStorage, home: home)
            guard storage.hasPrefix("/"), !storage.split(separator: "/").contains("..") else {
                throw SettingsError("the storage folder must be a full path (\(rawStorage))")
            }
            var library: String?
            var libraryNote: String?
            if let l = values["library"], !(l is NSNull) {
                guard let id = l as? String else { throw SettingsError("library must be a library id") }
                let trimmed = id.trimmingCharacters(in: .whitespaces)
                if !trimmed.isEmpty {
                    guard trimmed.range(of: uuidPattern, options: .regularExpression) != nil else {
                        throw SettingsError("library must be a library id (a UUID), not \(trimmed.prefix(60))")
                    }
                    library = trimmed.lowercased()
                }
            }
            if let m = values["mode"] {
                guard let mode = m as? String, mode == "all" || mode == "buffer" else { throw SettingsError("mode must be all or buffer") }
                s.mode = mode
            }
            if let x = try number(values["bufferMinutes"], "bufferMinutes", 1...1440) { s.bufferMinutes = x }
            if let raw = try number(values["keepFreeGB"], "keepFreeGB", 0...1e16) {
                let gb = keepFreeGB(raw, version: v.intValue)
                guard gb <= 10_000 else { throw SettingsError("keepFreeGB must be at most 10000 GB") }
                s.minFreeGB = gb
            }
            if let locations {
                guard let all = (try? JSONSerialization.jsonObject(with: locations)) as? [String: Any] else {
                    throw SettingsError("the capability's locations file is not a JSON object")
                }
                if let raw = all["storeOn"], !(raw is NSNull) {
                    guard let loc = raw as? [String: Any], loc["computerId"] is String, loc["path"] is String else {
                        throw SettingsError("the location storeOn is not {computerId, path, ...}")
                    }
                    library = nil
                    if let id = loc["libraryId"] as? String, !id.isEmpty {
                        if id.range(of: uuidPattern, options: .regularExpression) != nil {
                            library = id.lowercased()
                        } else {
                            libraryNote = "the location's library id is not a UUID (\(id.prefix(60))): ignored"
                        }
                    }
                }
            }
            if let x = try number(values["fps"], "fps", 1...60) { s.fps = Int(x) }
            if let x = try number(values["maxHeight"], "maxHeight", 240...4320) { s.maxHeight = Int(x) }
            if v.intValue >= appsListFromVersion {
                if let a = values["apps"], !(a is NSNull) { s.apps = try rulesFromAppList(a) }
            } else {
                var titles: [(app: String, title: String)] = []
                if let w = values["windowTitles"], !(w is NSNull) {
                    guard let list = w as? [[String: Any]] else { throw SettingsError("windowTitles must be a list of {app, title}") }
                    for item in list {
                        guard let app = item["app"] as? String, !app.isEmpty,
                              let title = item["title"] as? String, !title.isEmpty else {
                            throw SettingsError("each windowTitles item needs an app and a title")
                        }
                        titles.append((app, title))
                    }
                }
                if let a = values["apps"], !(a is NSNull) {
                    guard let ids = a as? [String] else { throw SettingsError("apps must be a list of app ids") }
                    var rules: [AppRule] = []
                    for id in ids where !id.isEmpty {
                        let narrowed = titles.filter { $0.app == id }
                        if narrowed.isEmpty {
                            rules.append(AppRule(bundleId: id))
                        } else {
                            // An app with window titles records ONLY its windows so titled.
                            rules += narrowed.map { AppRule(bundleId: id, windowTitle: $0.title) }
                        }
                    }
                    s.apps = rules
                }
            }
            var config = ToolConfig(settings: s, storage: storage, library: library, version: v.intValue)
            config.libraryNote = libraryNote
            return .success(config)
        } catch let error as SettingsError {
            return .failure(error)
        } catch {
            return .failure(SettingsError("\(error)"))
        }
    }
}

/// The settings version from which `apps` is ONE list of {app, titleEndsWith?} and `windowTitles` is gone.
/// The CLI's `APPS_LIST_FROM_VERSION`; both suites read Tests/RecorderCoreTests/app-rules.cases.json.
public let appsListFromVersion = 3

/// Version 3's `apps` as rules. An app with an entry without `titleEndsWith` records every window, whatever else is
/// listed for it; an app whose entries all carry one records only its windows whose title ends with one of them.
/// The rules come in the order each app first appears. An item that is neither an app id nor {app} is a FAILURE.
func rulesFromAppList(_ raw: Any) throws -> [AppRule] {
    guard let list = raw as? [Any] else { throw SettingsError("apps must be a list of {app, titleEndsWith}") }
    var order: [String] = []
    var whole = Set<String>()
    var titled: [String: [String]] = [:]
    for item in list {
        let app: String
        var title = ""
        if let id = item as? String {
            app = id
        } else if let entry = item as? [String: Any], let id = entry["app"] as? String {
            app = id
            if let t = entry["titleEndsWith"], !(t is NSNull) {
                guard let text = t as? String else { throw SettingsError("titleEndsWith must be text") }
                title = text
            }
        } else {
            throw SettingsError("each apps item needs an app")
        }
        if app.isEmpty { continue }
        if !order.contains(app) { order.append(app) }
        if title.isEmpty {
            whole.insert(app)
        } else if !(titled[app] ?? []).contains(title) {
            titled[app, default: []].append(title)
        }
    }
    var rules: [AppRule] = []
    for app in order {
        if whole.contains(app) {
            rules.append(AppRule(bundleId: app))
        } else {
            rules += (titled[app] ?? []).map { AppRule(bundleId: app, windowTitle: $0) }
        }
    }
    return rules
}

/// The three states the runner reads (`TOOL_STATES`).
public enum ToolState: String {
    case running, paused, stopped
}

/// What keeps the recorder from recording, as the menu and Synap say it.
public struct RecorderConditions: Equatable {
    public var settingsProblem: String?
    public var storageProblem: String?
    public var permissionMissing = false
    public var noApps = false
    /// Only for a capability install: its settings name no library to send to.
    public var noLibrary = false
    /// Why, when the recorder can say more than "none chosen" (a library id it ignored).
    public var noLibraryReason: String?
    public var diskProblem: String?
    public var userPaused = false
    /// Not blocking: a browser chosen both whole and only for some windows (nothing recorded in it, `resolveRule`).
    public var ruleConflict: String?
    /// Not blocking: the clips are not leaving this Mac (`senderProblem`).
    public var senderProblem: String?

    public init() {}
}

/// The state Synap shows for the recorder, and why. First match wins: a
/// broken setup before a person's pause (a paused recorder with no storage
/// would otherwise read "paused" while nothing could record anyway).
public func toolState(_ c: RecorderConditions) -> (state: ToolState, reason: String?) {
    if let p = c.settingsProblem { return (.stopped, "settings: \(p)") }
    if let p = c.storageProblem { return (.stopped, p) }
    if c.permissionMissing {
        return (.stopped, "Screen Recording not allowed: System Settings › Privacy & Security › Screen Recording, turn Synap Recorder on, then reopen it")
    }
    if c.noApps { return (.stopped, "no app chosen to record: choose apps in this tool's settings in Synap") }
    if c.noLibrary { return (.stopped, "no destination library: " + (c.noLibraryReason ?? "choose one in this tool's settings in Synap")) }
    if let p = c.diskProblem { return (.stopped, p) }
    if c.userPaused { return (.paused, "paused by you (menu or ⌃⌥⌘P)") }
    // Recording, with what the person should still know.
    return (.running, c.ruleConflict ?? c.senderProblem)
}

/// The rule the front app is recorded by, or why none.
public struct RuleChoice: Equatable {
    public var rule: AppRule?
    public var conflict: String?
}

/// Which rule records this app now. `default-browser` is resolved to the concrete browser FIRST, so a person who
/// chose the default browser only for its "Gmail" windows AND the same browser whole never gets the whole browser
/// recorded: that is a conflict, nothing is recorded in it, and the reason says why (fail closed). Among an app's
/// window-title rules, the one the front window matches is used (two titles on one browser both record).
public func resolveRule(bundleId: String?, rules: [AppRule], defaultBrowser: String?, title: String?, appName: String?) -> RuleChoice {
    guard let id = bundleId, !id.isEmpty else { return RuleChoice() }
    let candidates = rules.filter { rule in
        rule.bundleId == id || (rule.bundleId == "default-browser" && defaultBrowser != nil && defaultBrowser == id)
    }
    if candidates.isEmpty { return RuleChoice() }
    let whole = candidates.filter { $0.windowTitle == nil }
    let titled = candidates.filter { $0.windowTitle != nil }
    if !whole.isEmpty && !titled.isEmpty {
        let titles = titled.compactMap(\.windowTitle).joined(separator: ", ")
        return RuleChoice(rule: nil, conflict: "not recording \(appName ?? id): it is chosen whole and only for windows titled \(titles): keep one of the two in this tool's settings")
    }
    if let rule = whole.first { return RuleChoice(rule: rule) }
    return RuleChoice(rule: titled.first { titleMatches($0, title: title, appName: appName) })
}

/// The sender's last word (`~/.synap/recorder/sender.json`, written by `synap record send`): why clips are not
/// leaving this Mac, or nil. A problem it reported in the last 15 minutes is said; clips waiting while no pass ran
/// for 10 minutes means the sender (the Synap worker) is not running.
public func senderProblem(_ data: Data?, now: Date, waitingClips: Int) -> String? {
    let obj = data.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    func date(_ k: String) -> Date? {
        guard let s = obj?[k] as? String else { return nil }
        return iso.date(from: s) ?? plain.date(from: s)
    }
    let attempt = date("lastAttemptAt")
    if let problem = obj?["problem"] as? String, !problem.isEmpty, let attempt, now.timeIntervalSince(attempt) < 15 * 60 {
        return "clips are not sent: \(problem)"
    }
    if waitingClips > 0, attempt.map({ now.timeIntervalSince($0) >= 10 * 60 }) ?? true {
        return "\(waitingClips) clip(s) wait: the sender is not running (is the Synap worker running on this Mac? synap worker install)"
    }
    return nil
}

/// `/Volumes/T7/Recordings` → `T7`: the external disk a path is on, or nil for the Mac's own disk.
public func volumeName(of path: String) -> String? {
    let parts = path.split(separator: "/", omittingEmptySubsequences: true)
    guard parts.count >= 2, parts[0] == "Volumes" else { return nil }
    return String(parts[1])
}

/// The contract's cap on `reason` (`TOOL_STATE_REASON_MAX`, UTF-16 units as the runner counts them).
public let toolStateReasonMax = 300

/// One line a person reads: control characters (newlines, tabs) become
/// spaces, runs of spaces one, and it is cut to `toolStateReasonMax` with "…".
public func oneLineReason(_ text: String) -> String {
    var out = ""
    var lastSpace = false
    for scalar in text.unicodeScalars {
        let isControl = scalar.value < 0x20 || scalar.value == 0x7f || (0x80...0x9f).contains(scalar.value)
        if isControl || scalar == " " {
            if !lastSpace && !out.isEmpty { out.append(" ") }
            lastSpace = true
        } else {
            out.unicodeScalars.append(scalar)
            lastSpace = false
        }
    }
    out = out.trimmingCharacters(in: .whitespaces)
    if out.utf16.count <= toolStateReasonMax { return out }
    var cut = ""
    for ch in out {
        if cut.utf16.count + String(ch).utf16.count > toolStateReasonMax - 1 { break }
        cut.append(ch)
    }
    return cut + "…"
}

/// `state.json` as the runner reads it: `{"state", "reason"?, "since"?}`,
/// one small object (far under the 16 KB the runner accepts), `since` an ISO
/// 8601 date-time in UTC with a Z.
public func toolStateJSON(state: ToolState, reason: String?, since: Date) -> Data {
    let iso = ISO8601DateFormatter()
    iso.timeZone = TimeZone(identifier: "UTC")
    iso.formatOptions = [.withInternetDateTime]
    var obj: [String: Any] = ["state": state.rawValue, "since": iso.string(from: since)]
    if let reason {
        let line = oneLineReason(reason)
        if !line.isEmpty { obj["reason"] = line }
    }
    return (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])) ?? Data("{\"state\":\"\(state.rawValue)\"}".utf8)
}

/// The `since` of a `state.json` already there, when it says the same state and reason: a copy that is blocked
/// again at each launchd retry keeps the moment it first stopped instead of "just now".
public func previousToolStateSince(_ existing: Data?, state: ToolState, reason: String?) -> Date? {
    guard let existing, let obj = (try? JSONSerialization.jsonObject(with: existing)) as? [String: Any],
          obj["state"] as? String == state.rawValue,
          (obj["reason"] as? String) == reason.map(oneLineReason).flatMap({ $0.isEmpty ? nil : $0 }),
          let since = obj["since"] as? String else { return nil }
    return ISO8601DateFormatter().date(from: since)
}

// MARK: one recorder at a time

/// A running Synap Recorder (bundle id live.synap.recorder): its process, its bundle's path, its
/// CFBundleShortVersionString (nil when its Info.plist could not be read).
public struct RecorderCopy: Equatable {
    public var pid: Int32
    public var path: String
    public var version: String?
    public init(pid: Int32, path: String, version: String?) {
        self.pid = pid
        self.path = path
        self.version = version
    }
}

/// `0.10.0` → [0, 10, 0]; nil when a part is not a number ("dev", "1.2-beta", "").
public func dottedVersion(_ v: String) -> [Int]? {
    let parts = v.split(separator: ".", omittingEmptySubsequences: false)
    guard !parts.isEmpty else { return nil }
    var out: [Int] = []
    for part in parts {
        guard !part.isEmpty, part.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(part) else { return nil }
        out.append(n)
    }
    return out
}

/// Whether version `a` is LOWER than `b`, part by part as numbers (0.9.0 < 0.10.0; 0.4 = 0.4.0).
/// A version that is not dotted numbers is never lower: what cannot be compared is never asked to quit.
public func isOlderVersion(_ a: String, than b: String) -> Bool {
    guard let x = dottedVersion(a), let y = dottedVersion(b) else { return false }
    for i in 0..<max(x.count, y.count) {
        let p = i < x.count ? x[i] : 0, q = i < y.count ? y[i] : 0
        if p != q { return p < q }
    }
    return false
}

/// Whether `path` is `folder` or inside it (whole path components: `/a/bc` is not inside `/a/b`).
public func isInside(_ path: String, folder: String) -> Bool {
    let f = folder.hasSuffix("/") ? String(folder.dropLast()) : folder
    guard !f.isEmpty else { return false }
    return path == f || path.hasPrefix(f + "/")
}

/// The other copies this recorder asks to quit (politely: `terminate()`, never a forced kill) before it waits
/// for the one-recorder lock. Only the copy Synap installed and started (`ownManagedByPod`: run with
/// `--settings`, its bundle inside the tools folder) asks, and only a copy OUTSIDE the tools folder (installed
/// by hand) whose version is LOWER than its own: never a same or newer copy, never one inside the tools folder
/// (Synap's own install, retiring by itself), never when this copy is the hand-installed one.
public func copiesToAskToQuit(own: RecorderCopy, ownManagedByPod: Bool, toolsFolder: String, others: [RecorderCopy]) -> [RecorderCopy] {
    guard ownManagedByPod, isInside(own.path, folder: toolsFolder), let ownVersion = own.version else { return [] }
    return others.filter { other in
        guard other.pid != own.pid, !isInside(other.path, folder: toolsFolder), let v = other.version else { return false }
        return isOlderVersion(v, than: ownVersion)
    }
}

/// The reason `state.json` carries when another copy still holds the lock after the wait: who holds it and
/// what to do. Within `toolStateReasonMax`: a long path is cut at its start ("…" + its end, the app's name
/// kept), never the instruction.
public func otherRecorderRunningReason(_ holder: RecorderCopy?) -> String {
    let lead = "Another Synap Recorder is running"
    let tail = ": quit it from its menu-bar dot; this one starts within a minute."
    guard let holder, !holder.path.isEmpty else { return lead + tail }
    // Another bundle's Info.plist, not ours: named only when it reads as a short dotted version.
    let shown = holder.version.flatMap { v in
        v.count <= 20 && v.range(of: "^[0-9]+(\\.[0-9]+)*$", options: .regularExpression) != nil ? v : nil
    }
    let version = shown.map { ", version \($0)" } ?? ""
    let room = toolStateReasonMax - (lead + " (" + version + ")" + tail).utf16.count
    var path = holder.path
    if path.utf16.count > room {
        var end = ""
        for ch in path.reversed() {
            if end.utf16.count + String(ch).utf16.count > room - 1 { break }
            end = String(ch) + end
        }
        path = "…" + end
    }
    return lead + " (" + path + version + ")" + tail
}

/// One app a person can choose (the `list-apps` recipe): `{value, label, icon?, tags?}`.
public struct AppChoice: Equatable {
    public var value: String
    public var label: String
    /// A small picture of the app, `data:image/png;base64,…` (the contract's app icon), or nil.
    public var icon: String?
    /// What the settings form may key on (`showWhen: {field, tag}`): `browser` on each browser and on the default
    /// browser, so the form offers "titleEndsWith" for those only.
    public var tags: [String]
    public init(value: String, label: String, icon: String? = nil, tags: [String] = []) {
        self.value = value
        self.label = label
        self.icon = icon
        self.tags = tags
    }
}

/// The tag `list-apps` puts on a browser (and on `default-browser`).
public let browserTag = "browser"

/// The runner sends at most 64 KB of a recipe's answer (`HOST_VERB_STDOUT_CAP`):
/// a cut answer is no answer. The list stays under this, icons included.
public let appChoicesBudget = 60_000
/// The contract's longest icon (`SETTING_ICON_MAX`).
public let appIconMax = 16_384

/// The `list-apps` answer: the default browser first, then each installed
/// app once (by bundle id), by name. A value the settings would refuse
/// (empty, over 200 characters, a control character) is left out.
/// `browsers`: the bundle ids macOS can open an https link with (the app's
/// `browserBundleIds`, LaunchServices); each is tagged `browser`, and so is
/// `default-browser`.
public func appChoices(_ found: [(bundleId: String, name: String)], browsers: Set<String> = []) -> [AppChoice] {
    let ok: (String) -> Bool = { s in
        !s.isEmpty && s.utf16.count <= 200 && !s.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
    }
    var seen = Set<String>()
    var apps: [AppChoice] = []
    for (id, name) in found where ok(id) && !seen.contains(id) {
        seen.insert(id)
        apps.append(AppChoice(value: id, label: ok(name) ? name : id, tags: browsers.contains(id) ? [browserTag] : []))
    }
    apps.sort { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    return [AppChoice(value: "default-browser", label: "Your default browser", tags: [browserTag])] + apps.filter { $0.value != "default-browser" }
}

/// The list as the `list-apps` recipe prints it. Every app is listed; icons are
/// added in the list's order while the whole stays within `budget` bytes (an
/// app past it is listed without one), and only a valid small picture is sent.
public func appChoicesJSON(_ choices: [AppChoice], budget: Int = appChoicesBudget) -> Data {
    // Slashes unescaped: base64 is full of "/", and an escaped one would cost two bytes the estimate does not see.
    let encode: ([[String: Any]]) -> Data = { list in
        (try? JSONSerialization.data(withJSONObject: list, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("[]".utf8)
    }
    var list: [[String: Any]] = choices.map { c in
        var item: [String: Any] = ["value": c.value, "label": c.label]
        if !c.tags.isEmpty { item["tags"] = c.tags }
        return item
    }
    var size = encode(list).count
    var withIcon: [Int] = []
    for (i, c) in choices.enumerated() {
        guard let icon = c.icon, icon.utf8.count <= appIconMax,
              icon.hasPrefix("data:image/png;base64,") || icon.hasPrefix("data:image/jpeg;base64,") else { continue }
        // `,"icon":"<icon>"`: base64 needs no other escaping.
        let cost = icon.utf8.count + 10
        if size + cost > budget { continue }
        list[i]["icon"] = icon
        withIcon.append(i)
        size += cost
    }
    var out = encode(list)
    // Never over the cap: if the estimate was short, the last icons go first, never the apps.
    while out.count > budget, let last = withIcon.popLast() {
        list[last]["icon"] = nil
        out = encode(list)
    }
    return out
}
