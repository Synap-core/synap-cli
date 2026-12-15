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
        let a = clipName(start: start, app: "Claude", device: "MacBook Pro d’Équipe", nonce: "9f3a")
        let b = clipName(start: start, app: "Claude", device: "MacBook Pro d’Équipe", nonce: "07c1")
        XCTAssertNotEqual(a, b)
        XCTAssertTrue(a.hasPrefix("20261203T"))
        XCTAssertNotNil(a.range(of: #"^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$"#, options: .regularExpression), a)
    }
}

// The capability's files: settings.json (written by Synap's runner, read here)
// and state.json (written here, read by the runner). Contract: synap-cli#136.
final class ToolSettingsTests: XCTestCase {
    let home = "/Users/someone"
    let library = "00000000-0000-4000-8000-000000000001"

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
            #"{"version":1,"values":{"storage":"/x/rec","library":"the server"}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","windowTitles":[{"app":"x"}]}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","keepFreeGB":-1}}"#,
            #"{"version":1,"values":{"storage":"/x/rec","keepFreeGB":20000}}"#,             // 20,000 GB: over the bound
            #"{"version":2,"values":{"storage":"/x/rec","keepFreeGB":20000000000000}}"#,    // 20,000 GB in bytes too
        ] {
            if case .success = parse(bad) { XCTFail("\(bad) was read as valid settings") }
        }
    }

    // backend#1680: where the clips go is the `storeOn` location; the runner writes its library to locations.json.
    let other = "00000000-0000-4000-8000-0000000000aa"
    func parse(_ json: String, locations: String) -> Result<ToolConfig, SettingsError> {
        RecorderSettings.parseTool(Data(json.utf8), home: home, locations: Data(locations.utf8))
    }

    func testTheLibraryAtTheLocationWinsOverAnOlderLibrarySetting() throws {
        let values = #"{"version":2,"values":{"storage":"/x/rec","library":"\#(library)","storeOn":{"computerId":"c","path":"/data/lib"}}}"#
        let at = #"{"storeOn":{"computerId":"c","computerName":"devbox","path":"/data/lib","location":"devbox:/data/lib","libraryId":"\#(other.uppercased())"}}"#
        XCTAssertEqual(try parse(values, locations: at).get().library, other)
        // Its library not made yet: no library (the recorder stops and says so), never the older setting.
        let notYet = #"{"storeOn":{"computerId":"c","path":"/data/lib","libraryId":null}}"#
        XCTAssertNil(try parse(values, locations: notYet).get().library)
        // No locations file: the older setting.
        XCTAssertEqual(try parse(values).get().library, library)
    }

    func testALocationsFileItCannotReadIsAFailure() {
        for bad in ["{ not json", "[]", #"{"storeOn":"devbox:/data"}"#, #"{"storeOn":{"path":"/data"}}"#] {
            if case .success = parse(#"{"version":1,"values":{"storage":"/x/rec"}}"#, locations: bad) { XCTFail("\(bad) was read") }
        }
    }

    /// ONE rule, shared with the CLI (test/record-capability.test.ts reads the same file): GB in settings version 1,
    /// bytes from version 2.
    func testKeepFreeByTheSettingsVersionTheSharedCases() throws {
        struct Case: Decodable { var version: Int; var keepFreeGB: Double; var gb: Double }
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("keep-free.cases.json")
        let cases = try JSONDecoder().decode([String: [Case]].self, from: Data(contentsOf: file).withoutRule())["cases"] ?? []
        XCTAssertGreaterThanOrEqual(cases.count, 6, "the shared cases were read")
        for c in cases {
            XCTAssertEqual(keepFreeGB(c.keepFreeGB, version: c.version), c.gb, accuracy: 1e-12, "\(c)")
            let json = #"{"version":\#(c.version),"values":{"storage":"/x/rec","keepFreeGB":\#(Int(c.keepFreeGB))}}"#
            XCTAssertEqual(try parse(json).get().settings.minFreeGB, c.gb, accuracy: 1e-12, "\(c)")
        }
    }

    func testALibraryIdThatIsNotAUUIDIsIgnoredAndSaidWhy() throws {
        let values = #"{"version":2,"values":{"storage":"/x/rec","storeOn":{"computerId":"c","path":"/data/lib"}}}"#
        let c = try parse(values, locations: #"{"storeOn":{"computerId":"c","path":"/data/lib","libraryId":"the server"}}"#).get()
        XCTAssertNil(c.library)
        XCTAssertEqual(c.libraryNote, "the location's library id is not a UUID (the server): ignored")
        var conditions = RecorderConditions()
        conditions.noLibrary = true
        conditions.noLibraryReason = c.libraryNote
        XCTAssertEqual(toolState(conditions).reason, "no destination library: the location's library id is not a UUID (the server): ignored")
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

// Dec 2026: a hand-installed 0.1.0 held the one-recorder lock and Synap's 0.4.0 exited 75 for four days,
// silently. The copy Synap started asks an older hand-installed one to quit, and says it when it cannot start.
final class OtherCopyTests: XCTestCase {
    let tools = "/Users/someone/.synap/tools/opt"
    var pods: RecorderCopy { RecorderCopy(pid: 100, path: "/Users/someone/.synap/tools/opt/screen-recorder/SynapRecorder.app", version: "0.4.1") }
    func handInstalled(_ version: String?, pid: Int32 = 200) -> RecorderCopy {
        RecorderCopy(pid: pid, path: "/Users/someone/Applications/SynapRecorder.app", version: version)
    }

    func testVersionsAreComparedAsNumbers() {
        XCTAssertTrue(isOlderVersion("0.9.0", than: "0.10.0"))
        XCTAssertFalse(isOlderVersion("0.10.0", than: "0.9.0"))
        XCTAssertTrue(isOlderVersion("0.1.0", than: "0.4.1"))
        XCTAssertTrue(isOlderVersion("0.4", than: "0.4.1"))
        XCTAssertFalse(isOlderVersion("0.4.0", than: "0.4"))
        XCTAssertFalse(isOlderVersion("0.4.1", than: "0.4.1"))
        XCTAssertFalse(isOlderVersion("dev", than: "0.4.1"))
        XCTAssertFalse(isOlderVersion("0.1.0", than: "dev"))
        XCTAssertFalse(isOlderVersion("0.1-beta", than: "0.4.1"))
        XCTAssertEqual(dottedVersion("0.10.0"), [0, 10, 0])
        XCTAssertNil(dottedVersion(""))
        XCTAssertNil(dottedVersion("1..2"))
    }

    func testAnOlderCopyOutsideTheToolsFolderIsAskedToQuit() {
        XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: true, toolsFolder: tools, others: [handInstalled("0.1.0")]),
                       [handInstalled("0.1.0")])
        var own = pods
        own.version = "0.10.0"
        XCTAssertEqual(copiesToAskToQuit(own: own, ownManagedByPod: true, toolsFolder: tools, others: [handInstalled("0.9.0")]).count, 1)
    }

    func testASameOrNewerOrUnknownCopyIsNeverAsked() {
        for v in ["0.4.1", "0.4.2", "0.10.0", "1.0", "dev", nil] as [String?] {
            XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: true, toolsFolder: tools, others: [handInstalled(v)]), [], "\(v ?? "nil")")
        }
    }

    func testACopyInsideTheToolsFolderIsNeverAsked() {
        let retiring = RecorderCopy(pid: 300, path: tools + "/screen-recorder/SynapRecorder.app", version: "0.4.0")
        XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: true, toolsFolder: tools, others: [retiring]), [])
        XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: true, toolsFolder: tools + "/", others: [retiring]), [])
        // A sibling folder whose name only starts like the tools folder is outside it.
        let sibling = RecorderCopy(pid: 301, path: tools + "-old/SynapRecorder.app", version: "0.1.0")
        XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: true, toolsFolder: tools, others: [sibling]), [sibling])
    }

    func testTheHandInstalledCopyNeverAsks() {
        XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: false, toolsFolder: tools, others: [handInstalled("0.1.0")]), [])
        let ownOutside = RecorderCopy(pid: 100, path: "/Applications/SynapRecorder.app", version: "0.4.1")
        XCTAssertEqual(copiesToAskToQuit(own: ownOutside, ownManagedByPod: true, toolsFolder: tools, others: [handInstalled("0.1.0")]), [])
        var noVersion = pods
        noVersion.version = nil
        XCTAssertEqual(copiesToAskToQuit(own: noVersion, ownManagedByPod: true, toolsFolder: tools, others: [handInstalled("0.1.0")]), [])
    }

    func testThisProcessIsNeverAskedToQuit() {
        XCTAssertEqual(copiesToAskToQuit(own: pods, ownManagedByPod: true, toolsFolder: tools, others: [handInstalled("0.1.0", pid: 100)]), [])
    }

    func testAVersionThatIsNotShortAndDottedIsLeftOut() {
        // Another bundle's Info.plist: a long or odd value never pushes the instruction past the 300 cap.
        let long = String(repeating: "9", count: 400)
        for odd in [long, "0.4.1-beta", "dev"] {
            let reason = otherRecorderRunningReason(handInstalled(odd))
            XCTAssertFalse(reason.contains("version"), odd)
            XCTAssertTrue(reason.hasSuffix("quit it from its menu-bar dot; this one starts within a minute."), odd)
            XCTAssertLessThanOrEqual(reason.utf16.count, toolStateReasonMax, odd)
        }
    }

    func testTheReasonNamesTheHolderAndWhatToDo() {
        XCTAssertEqual(otherRecorderRunningReason(handInstalled("0.1.0")),
                       "Another Synap Recorder is running (/Users/someone/Applications/SynapRecorder.app, version 0.1.0): quit it from its menu-bar dot; this one starts within a minute.")
        XCTAssertEqual(otherRecorderRunningReason(nil),
                       "Another Synap Recorder is running: quit it from its menu-bar dot; this one starts within a minute.")
        XCTAssertEqual(otherRecorderRunningReason(handInstalled(nil)),
                       "Another Synap Recorder is running (/Users/someone/Applications/SynapRecorder.app): quit it from its menu-bar dot; this one starts within a minute.")
    }

    func testALongPathIsCutAtItsStartNeverTheInstruction() {
        let deep = "/Users/someone/" + String(repeating: "folder/", count: 60) + "SynapRecorder.app"
        let reason = otherRecorderRunningReason(RecorderCopy(pid: 2, path: deep, version: "0.1.0"))
        XCTAssertLessThanOrEqual(reason.utf16.count, toolStateReasonMax)
        XCTAssertTrue(reason.hasPrefix("Another Synap Recorder is running (…"))
        XCTAssertTrue(reason.hasSuffix("SynapRecorder.app, version 0.1.0): quit it from its menu-bar dot; this one starts within a minute."))
        XCTAssertEqual(oneLineReason(reason), reason)
    }

    func testABlockedRetryKeepsWhenItFirstStopped() {
        let since = Date(timeIntervalSince1970: 1_796_322_011)
        let reason = otherRecorderRunningReason(handInstalled("0.1.0"))
        let file = toolStateJSON(state: .stopped, reason: reason, since: since)
        XCTAssertEqual(previousToolStateSince(file, state: .stopped, reason: reason), since)
        XCTAssertNil(previousToolStateSince(file, state: .stopped, reason: otherRecorderRunningReason(nil)))
        XCTAssertNil(previousToolStateSince(file, state: .running, reason: reason))
        XCTAssertNil(previousToolStateSince(nil, state: .stopped, reason: reason))
        XCTAssertNil(previousToolStateSince(Data("not json".utf8), state: .stopped, reason: reason))
    }
}

final class AppChoiceTests: XCTestCase {
    func testTheDefaultBrowserFirstThenEachAppOnceByName() throws {
        let found = [("com.apple.mail", "Mail"), ("live.synap.browser", "Synap"), ("com.apple.mail", "Mail"),
                     ("", "Nameless"), ("com.bad\nid", "Bad"), ("com.anthropic.claudefordesktop", "Claude")]
        let choices = appChoices(found.map { (bundleId: $0.0, name: $0.1) })
        XCTAssertEqual(choices.map(\.value), ["default-browser", "com.anthropic.claudefordesktop", "com.apple.mail", "live.synap.browser"])
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: appChoicesJSON(choices)) as? [[String: Any]])
        XCTAssertEqual(json.first?["value"] as? String, "default-browser")
        XCTAssertEqual(json.first?["label"] as? String, "Your default browser")
        XCTAssertEqual(json.first?["tags"] as? [String], ["browser"])
    }

    func testEachBrowserAndTheDefaultBrowserAreTaggedBrowserNothingElse() throws {
        let found = [("com.apple.mail", "Mail"), ("com.google.Chrome", "Google Chrome"), ("com.apple.Safari", "Safari")]
        let choices = appChoices(found.map { (bundleId: $0.0, name: $0.1) }, browsers: ["com.google.Chrome", "com.apple.Safari", "not.installed"])
        XCTAssertEqual(choices.map(\.value), ["default-browser", "com.google.Chrome", "com.apple.mail", "com.apple.Safari"])
        XCTAssertEqual(choices.map(\.tags), [["browser"], ["browser"], [], ["browser"]])
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: appChoicesJSON(choices)) as? [[String: Any]])
        XCTAssertEqual(json.map { $0["tags"] as? [String] }, [["browser"], ["browser"], nil, ["browser"]])
        // Without the list of browsers, only the default browser is tagged.
        XCTAssertEqual(appChoices(found.map { (bundleId: $0.0, name: $0.1) }).map(\.tags), [["browser"], [], [], []])
    }

    /// A 32 px PNG of an app icon is 1 to 3 KB as a data URI; a Mac holds 50 to 150 apps.
    func testEveryAppIsListedAndTheWholeStaysUnderTheRunnersCap() throws {
        // Real base64 is full of "/" (JSON may escape it): the budget must count what is printed.
        let icon = "data:image/png;base64," + String(repeating: "A/b+", count: 750)
        let choices = (0..<150).map { AppChoice(value: "com.example.app\($0)", label: "App \($0)", icon: icon) }
        let data = appChoicesJSON(choices)
        XCTAssertLessThanOrEqual(data.count, appChoicesBudget)
        XCTAssertLessThan(appChoicesBudget, 64 * 1024)
        // The budget is used exactly: as many icons as fit in what is PRINTED (a byte the count misses shows here).
        let bare = appChoicesJSON(choices.map { AppChoice(value: $0.value, label: $0.label) }).count
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: String]])
        XCTAssertEqual(json.map { $0["value"]! }, choices.map(\.value), "every app is listed, icon or not")
        let withIcon = json.filter { $0["icon"] != nil }.count
        XCTAssertEqual(withIcon, (appChoicesBudget - bare) / (icon.utf8.count + 10))
        XCTAssertGreaterThan(withIcon, 10)
        XCTAssertLessThan(withIcon, 150)
        // The icons go to the first apps of the list, in order.
        XCTAssertEqual(json.prefix(withIcon).filter { $0["icon"] == icon }.count, withIcon)
    }

    func testAnIconPrintedLongerThanCountedNeverPushesTheListPastTheCap() throws {
        // Quotes are escaped when printed (two bytes each): the count is short, the cap still holds.
        let icon = "data:image/png;base64," + String(repeating: "\"", count: 3_000)
        let choices = (0..<60).map { AppChoice(value: "com.example.app\($0)", label: "App \($0)", icon: icon) }
        let data = appChoicesJSON(choices)
        XCTAssertLessThanOrEqual(data.count, appChoicesBudget)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: String]])
        XCTAssertEqual(json.count, 60, "every app is still listed")
    }

    func testOnlyASmallPictureIsSentAsAnIcon() throws {
        let ok = "data:image/png;base64,iVBORw0KGgo="
        let choices = [
            AppChoice(value: "a.ok", label: "OK", icon: ok),
            AppChoice(value: "b.big", label: "Big", icon: "data:image/png;base64," + String(repeating: "A", count: appIconMax)),
            AppChoice(value: "c.svg", label: "Svg", icon: "data:image/svg+xml;base64,PHN2Zz4="),
            AppChoice(value: "d.none", label: "None"),
        ]
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: appChoicesJSON(choices)) as? [[String: String]])
        XCTAssertEqual(json.map { $0["icon"] }, [ok, nil, nil, nil])
    }
}

// ONE rule for apps and window titles, shared with the CLI (test/record-capability.test.ts reads the same file):
// app-rules.cases.json. Each case: the runner's values → the rules (both suites), then which rule records the front
// window (here).
final class SharedAppRuleCases: XCTestCase {
    // `values` is read raw (JSONSerialization): from settings version 3 `apps` mixes ids and {app, titleEndsWith}.
    struct Case: Decodable {
        struct Rule: Decodable, Equatable {
            var bundleId: String
            var windowTitle: String?
        }
        struct Expect: Decodable {
            var record: Bool
            var windowTitle: String?
            var conflict: Bool?
        }
        var name: String
        var version: Int
        var rules: [Rule]?
        var refused: Bool?
        var defaultBrowser: String?
        var front: String?
        var title: String?
        var expect: Expect?
    }

    func testEveryCase() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("app-rules.cases.json")
        let data = try Data(contentsOf: file)
        let cases = try JSONDecoder().decode([String: [Case]].self, from: data)["cases"] ?? []
        let raw = try XCTUnwrap((JSONSerialization.jsonObject(with: data) as? [String: Any])?["cases"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 6, "the shared cases were read")
        XCTAssertTrue(cases.contains { $0.version >= appsListFromVersion }, "version 3 cases")
        XCTAssertTrue(cases.contains { $0.version < appsListFromVersion }, "version 2 cases")
        for (i, c) in cases.enumerated() {
            var values = try XCTUnwrap(raw[i]["values"] as? [String: Any], c.name)
            values["storage"] = "/x/rec"
            let file = try JSONSerialization.data(withJSONObject: ["version": c.version, "values": values])
            let parsed = RecorderSettings.parseTool(file, home: "/Users/someone")
            if c.refused == true {
                if case .success = parsed { XCTFail("\(c.name): read, should be refused") }
                continue
            }
            let config = try parsed.get()
            XCTAssertEqual(config.settings.apps.map { Case.Rule(bundleId: $0.bundleId, windowTitle: $0.windowTitle) }, c.rules ?? [], c.name)
            let expect = try XCTUnwrap(c.expect, c.name)
            let choice = resolveRule(bundleId: c.front, rules: config.settings.apps, defaultBrowser: c.defaultBrowser, title: c.title, appName: "Browser")
            let records = choice.rule.map { titleMatches($0, title: c.title, appName: "Browser") } ?? false
            XCTAssertEqual(records, expect.record, c.name)
            if expect.record { XCTAssertEqual(choice.rule?.windowTitle, expect.windowTitle, c.name) }
            XCTAssertEqual(choice.conflict != nil, expect.conflict ?? false, c.name)
        }
    }
}

final class SenderAndDiskTests: XCTestCase {
    let now = Date(timeIntervalSince1970: 1_796_400_000)
    func json(_ o: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: o) }
    func ago(_ s: TimeInterval) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(-s)) }

    func testClipsWaitingWithNoRecentPassSayTheSenderIsNotRunning() {
        XCTAssertNil(senderProblem(nil, now: now, waitingClips: 0))
        XCTAssertTrue(senderProblem(nil, now: now, waitingClips: 3)!.contains("the sender is not running"))
        XCTAssertTrue(senderProblem(json(["lastAttemptAt": ago(11 * 60), "lastOkAt": ago(11 * 60)]), now: now, waitingClips: 1)!.contains("not running"))
        XCTAssertNil(senderProblem(json(["lastAttemptAt": ago(60), "lastOkAt": ago(60)]), now: now, waitingClips: 1))
    }

    func testARecentProblemOfTheSenderIsSaid() {
        let p = senderProblem(json(["lastAttemptAt": ago(60), "problem": "library 1234 moved from a to b: not followed"]), now: now, waitingClips: 1)
        XCTAssertEqual(p, "clips are not sent: library 1234 moved from a to b: not followed")
        XCTAssertNil(senderProblem(json(["lastAttemptAt": ago(20 * 60), "problem": "old"]), now: now, waitingClips: 0))
    }

    func testTheStateCarriesANoteWhileRecording() {
        var c = RecorderConditions()
        c.senderProblem = "3 clip(s) wait: the sender is not running"
        XCTAssertEqual(toolState(c).state, .running)
        XCTAssertEqual(toolState(c).reason, "3 clip(s) wait: the sender is not running")
    }

    func testTheExternalDiskOfAPath() {
        XCTAssertEqual(volumeName(of: "/Volumes/T7/Recordings"), "T7")
        XCTAssertNil(volumeName(of: "/Volumes"))
        XCTAssertNil(volumeName(of: "/Users/someone/Movies"))
    }
}

private extension Data {
    /// The case file without its `rule` sentence (a string the cases' decoder does not take).
    func withoutRule() throws -> Data {
        var o = try XCTUnwrap(JSONSerialization.jsonObject(with: self) as? [String: Any])
        o.removeValue(forKey: "rule")
        return try JSONSerialization.data(withJSONObject: o)
    }
}
