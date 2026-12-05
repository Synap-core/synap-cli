import CoreGraphics
import Foundation
import XCTest
@testable import RecorderCore

// The privacy-critical rules of Synap Recorder: run by `swift test` in
// .github/workflows/recorder.yml on the macOS runner.

final class TitleRuleTests: XCTestCase {
    let gmail = AppRule(bundleId: "default-browser", name: "Gmail", windowTitle: "Gmail")

    func testGmailWindowsMatch() {
        XCTAssertTrue(titleMatches(gmail, title: "Inbox (3) - me@gmail.com - Gmail", appName: "Google Chrome"))
        XCTAssertTrue(titleMatches(gmail, title: "Gmail", appName: "Safari"))
        // A browser that adds its own name after the page title.
        XCTAssertTrue(titleMatches(gmail, title: "Inbox - me@gmail.com - Gmail — Zen Browser", appName: "Zen"))
    }

    func testPagesThatOnlyMentionGmailDoNotMatch() {
        XCTAssertFalse(titleMatches(gmail, title: "Gmail tips - My blog", appName: "Google Chrome"))
        XCTAssertFalse(titleMatches(gmail, title: "How to leave Gmail", appName: "Google Chrome"))
        XCTAssertFalse(titleMatches(gmail, title: "MyBank - Accounts", appName: "Google Chrome"))
        XCTAssertFalse(titleMatches(gmail, title: "notgmail", appName: "Google Chrome"))
        XCTAssertFalse(titleMatches(gmail, title: "Inbox - Gmail — Zen Browser - MyBank", appName: "Zen"))
        XCTAssertFalse(titleMatches(gmail, title: nil, appName: "Safari"))
        XCTAssertFalse(titleMatches(gmail, title: "", appName: "Safari"))
    }

    func testARuleWithNoTitleMatchesEveryWindow() {
        XCTAssertTrue(titleMatches(AppRule(bundleId: "com.apple.mail"), title: "anything", appName: "Mail"))
        XCTAssertTrue(titleMatches(AppRule(bundleId: "com.apple.mail"), title: nil, appName: "Mail"))
    }
}

final class WindowSelectionTests: XCTestCase {
    let gmail = AppRule(bundleId: "default-browser", name: "Gmail", windowTitle: "Gmail")
    let r = CGRect(x: 0, y: 0, width: 100, height: 100)

    func testOnlyTheAppsMatchingNormalWindowsAreSelected() {
        let windows = [
            WindowInfo(id: 1, pid: 10, layer: 0, title: "Inbox - me@gmail.com - Gmail", bounds: r),
            WindowInfo(id: 2, pid: 10, layer: 0, title: "MyBank - Accounts", bounds: r),
            WindowInfo(id: 3, pid: 10, layer: 3, title: "Gmail", bounds: r),        // a panel, not a window
            WindowInfo(id: 4, pid: 11, layer: 0, title: "Sent - Gmail", bounds: r),  // another app
            WindowInfo(id: 5, pid: 10, layer: 0, title: "Sent - me@gmail.com - Gmail", bounds: r),
        ]
        XCTAssertEqual(matchingWindowIDs(windows, pid: 10, rule: gmail, appName: "Google Chrome"), [1, 5])
        XCTAssertEqual(frontWindow(windows, pid: 10)?.id, 1)
    }

    func testAWindowThatNavigatesAwayLeavesTheSet() {
        var windows = [
            WindowInfo(id: 1, pid: 10, layer: 0, title: "Inbox - me@gmail.com - Gmail", bounds: r),
            WindowInfo(id: 2, pid: 10, layer: 0, title: "Sent - me@gmail.com - Gmail", bounds: r),
        ]
        let before = matchingWindowIDs(windows, pid: 10, rule: gmail, appName: "Google Chrome")
        windows[1].title = "MyBank - Accounts"
        let after = matchingWindowIDs(windows, pid: 10, rule: gmail, appName: "Google Chrome")
        XCTAssertEqual(before, [1, 2])
        XCTAssertEqual(after, [1])
    }
}

final class RuleTests: XCTestCase {
    func testDefaultBrowserAndBundleIds() {
        let rules = [AppRule(bundleId: "com.apple.mail"), AppRule(bundleId: "default-browser", windowTitle: "Gmail")]
        XCTAssertEqual(ruleFor(bundleId: "com.apple.mail", rules: rules, defaultBrowser: "com.google.Chrome")?.bundleId, "com.apple.mail")
        XCTAssertEqual(ruleFor(bundleId: "com.google.Chrome", rules: rules, defaultBrowser: "com.google.Chrome")?.bundleId, "default-browser")
        XCTAssertNil(ruleFor(bundleId: "com.apple.Safari", rules: rules, defaultBrowser: "com.google.Chrome"))
        XCTAssertNil(ruleFor(bundleId: "com.google.Chrome", rules: rules, defaultBrowser: nil))
        XCTAssertNil(ruleFor(bundleId: nil, rules: rules, defaultBrowser: nil))
        XCTAssertNil(ruleFor(bundleId: "com.apple.mail", rules: [], defaultBrowser: nil))
    }
}

final class SettingsTests: XCTestCase {
    func testNoFileRecordsNothing() throws {
        let s = try RecorderSettings.parse(nil).get()
        XCTAssertEqual(s.apps, [])
        XCTAssertEqual(s.awaySeconds, 120)
        XCTAssertEqual(s.maxMinutes, 10)
        XCTAssertFalse(s.mic)
    }

    func testAValidFileIsRead() throws {
        let json = #"{"mode":"buffer","apps":[{"bundleId":"com.apple.mail","name":"Mail"},{"bundleId":"default-browser","windowTitle":"Gmail"}],"segment":{"awaySeconds":60,"maxMinutes":5},"video":{"fps":24,"codec":"hevc"},"audio":{"mic":true},"limits":{"maxOutboxGB":2}}"#
        let s = try RecorderSettings.parse(Data(json.utf8)).get()
        XCTAssertEqual(s.mode, "buffer")
        XCTAssertEqual(s.apps, [AppRule(bundleId: "com.apple.mail", name: "Mail"), AppRule(bundleId: "default-browser", windowTitle: "Gmail")])
        XCTAssertEqual(s.awaySeconds, 60)
        XCTAssertEqual(s.fps, 24)
        XCTAssertEqual(s.codec, "hevc")
        XCTAssertTrue(s.mic)
        XCTAssertEqual(s.maxOutboxGB, 2)
    }

    func testABrokenOrInvalidFileIsAFailureNeverTheDefaults() {
        for bad in [
            "{ not json",
            "[]",
            #"{"mode":"sometimes"}"#,
            #"{"apps":"Mail"}"#,
            #"{"apps":[{"name":"Mail"}]}"#,
            #"{"video":{"fps":500}}"#,
            #"{"video":{"fps":"30"}}"#,
            #"{"audio":{"mic":1}}"#,
            #"{"segment":{"awaySeconds":true}}"#,
        ] {
            if case .success = RecorderSettings.parse(Data(bad.utf8)) {
                XCTFail("\(bad) was read as valid settings")
            }
        }
    }
}

final class LimitTests: XCTestCase {
    let gb: Int64 = 1_073_741_824

    func testLimits() {
        XCTAssertNil(limitReached(outboxBytes: 1 * gb, freeBytes: 50 * gb, maxOutboxGB: 20, minFreeGB: 5))
        XCTAssertNotNil(limitReached(outboxBytes: 20 * gb, freeBytes: 50 * gb, maxOutboxGB: 20, minFreeGB: 5))
        XCTAssertNotNil(limitReached(outboxBytes: 0, freeBytes: 4 * gb, maxOutboxGB: 20, minFreeGB: 5))
        XCTAssertNil(limitReached(outboxBytes: 0, freeBytes: nil, maxOutboxGB: 20, minFreeGB: 5))
    }
}

final class ClipNameTests: XCTestCase {
    func testNamesAreUniqueAndSafe() {
        let start = Date(timeIntervalSince1970: 1_796_322_011.123)
        let a = clipName(start: start, app: "Claude", device: "MacBook Pro d’Antoine", nonce: "9f3a")
        let b = clipName(start: start, app: "Claude", device: "MacBook Pro d’Antoine", nonce: "07c1")
        XCTAssertNotEqual(a, b)
        XCTAssertTrue(a.hasPrefix("20261203T"))
        XCTAssertNotNil(a.range(of: #"^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$"#, options: .regularExpression), a)
    }
}

// The capability's files: settings.json (written by Synap's runner, read here)
// and state.json (written here, read by the runner). Contract: synap-cli#136.
final class ToolSettingsTests: XCTestCase {
    let home = "/Users/someone"
    let library = "580a6bf5-be53-42cd-8409-eb86771c866e"

    func parse(_ json: String) -> Result<ToolConfig, SettingsError> {
        RecorderSettings.parseTool(Data(json.utf8), home: home)
    }

    func testTheRunnersFileIsRead() throws {
        let json = #"{"version":1,"values":{"apps":["com.apple.mail","default-browser"],"windowTitles":[{"app":"default-browser","title":"Gmail"}],"storage":"~/Movies/Synap","library":"\#(library)","mode":"buffer","bufferMinutes":15,"keepFreeGB":8,"fps":24,"maxHeight":720,"aNewerKey":true}}"#
        let c = try parse(json).get()
        XCTAssertEqual(c.storage, "/Users/someone/Movies/Synap")
        XCTAssertEqual(c.library, library)
        XCTAssertEqual(c.version, 1)
        XCTAssertEqual(c.settings.mode, "buffer")
        XCTAssertEqual(c.settings.bufferMinutes, 15)
        XCTAssertEqual(c.settings.minFreeGB, 8)
        XCTAssertEqual(c.settings.fps, 24)
        XCTAssertEqual(c.settings.maxHeight, 720)
        // An app with window titles records ONLY its windows so titled.
        XCTAssertEqual(c.settings.apps, [AppRule(bundleId: "com.apple.mail"), AppRule(bundleId: "default-browser", windowTitle: "Gmail")])
    }

    func testDefaultsHoldForWhatTheFileLeavesOut() throws {
        let c = try parse(#"{"version":3,"values":{"storage":"{home}/Recordings","apps":[]}}"#).get()
        XCTAssertEqual(c.storage, "/Users/someone/Recordings")
        XCTAssertNil(c.library)
        XCTAssertEqual(c.settings.apps, [])
        XCTAssertEqual(c.settings.minFreeGB, 5)
        XCTAssertEqual(c.settings.mode, "all")
    }

    func testABrokenOrInvalidFileIsAFailureNeverTheDefaults() {
        for bad in [
            "{ not json",
            "[]",
            #"{"values":{"storage":"/Volumes/X/rec"}}"#,                         // no version
            #"{"version":1}"#,                                                     // no values
            #"{"version":0,"values":{"storage":"/x/rec"}}"#,
            #"{"version":1,"values":{}}"#,                                         // no storage
            #"{"version":1,"values":{"storage":"Movies"}}"#,                       // relative
            #"{"version":1,"values":{"storage":"/x/../etc"}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","apps":"Mail"}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","mode":"sometimes"}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","fps":500}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","keepFreeGB":"5"}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","library":"the devbox"}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","windowTitles":[{"app":"x"}]}}"#,
        ] {
            if case .success = parse(bad) { XCTFail("\(bad) was read as valid settings") }
        }
    }
}

final class ToolStateTests: XCTestCase {
    func testEachConditionIsSaidAndAPersonsPauseIsPaused() {
        var c = RecorderConditions()
        XCTAssertEqual(toolState(c).state, .running)
        XCTAssertNil(toolState(c).reason)
        c.userPaused = true
        XCTAssertEqual(toolState(c).state, .paused)
        c.diskProblem = limitReached(outboxBytes: 0, freeBytes: 3_006_477_107, maxOutboxGB: 20, minFreeGB: 5)
        XCTAssertEqual(toolState(c).state, .stopped)
        XCTAssertEqual(toolState(c).reason, "only 2.8 GB free on this Mac (keeps 5 GB free)")
        c.noLibrary = true
        XCTAssertEqual(toolState(c).reason, "no destination library: choose one in this tool's settings in Synap")
        c.noApps = true
        XCTAssertTrue(toolState(c).reason!.hasPrefix("no app chosen"))
        c.permissionMissing = true
        XCTAssertTrue(toolState(c).reason!.hasPrefix("Screen Recording not allowed"))
        c.storageProblem = "the storage folder /Volumes/T7/rec is not there (is its disk connected?)"
        XCTAssertEqual(toolState(c).reason, c.storageProblem)
        c.settingsProblem = "no storage folder is set"
        XCTAssertEqual(toolState(c).state, .stopped)
        XCTAssertEqual(toolState(c).reason, "settings: no storage folder is set")
    }

    func testStateJsonIsTheContractsShape() throws {
        let since = Date(timeIntervalSince1970: 1_796_322_011.5)
        let data = toolStateJSON(state: .stopped, reason: "only 2.8 GB free\non this Mac", since: since)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(obj.keys), ["state", "reason", "since"])
        XCTAssertEqual(obj["state"] as? String, "stopped")
        XCTAssertEqual(obj["reason"] as? String, "only 2.8 GB free on this Mac")
        XCTAssertEqual(obj["since"] as? String, "2026-12-03T18:20:11Z")
        XCTAssertLessThan(data.count, 16 * 1024)
        let running = try XCTUnwrap(JSONSerialization.jsonObject(with: toolStateJSON(state: .running, reason: nil, since: since)) as? [String: Any])
        XCTAssertEqual(Set(running.keys), ["state", "since"])
    }

    func testAReasonIsOneLineOfAtMost300() {
        XCTAssertEqual(oneLineReason("a\tb\r\n\u{0}c  d\u{7f}"), "a b c d")
        let long = oneLineReason(String(repeating: "é", count: 400) + "\n" + String(repeating: "x", count: 400))
        XCTAssertEqual(long.utf16.count, 300)
        XCTAssertTrue(long.hasSuffix("…"))
        XCTAssertFalse(long.contains("\n"))
        // Cut by characters, never inside one: an emoji (2 UTF-16 units) is kept whole or dropped.
        let emoji = oneLineReason(String(repeating: "😀", count: 200))
        XCTAssertLessThanOrEqual(emoji.utf16.count, 300)
        XCTAssertEqual(emoji.unicodeScalars.filter { $0.value == 0xFFFD }.count, 0)
    }
}

final class AppChoiceTests: XCTestCase {
    func testTheDefaultBrowserFirstThenEachAppOnceByName() throws {
        let found = [("com.apple.mail", "Mail"), ("live.synap.browser", "Synap"), ("com.apple.mail", "Mail"),
                     ("", "Nameless"), ("com.bad\nid", "Bad"), ("com.anthropic.claudefordesktop", "Claude")]
        let choices = appChoices(found.map { (bundleId: $0.0, name: $0.1) })
        XCTAssertEqual(choices.map(\.value), ["default-browser", "com.anthropic.claudefordesktop", "com.apple.mail", "live.synap.browser"])
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: appChoicesJSON(choices)) as? [[String: String]])
        XCTAssertEqual(json.first, ["value": "default-browser", "label": "Your default browser"])
    }
}
