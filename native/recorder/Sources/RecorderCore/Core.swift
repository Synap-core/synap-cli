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
