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
