import AppKit
import Carbon.HIToolbox
import RecorderCore

/// The menu-bar item: a red dot while recording, a hollow one when idle or
/// paused, a warning sign when Screen Recording is not allowed yet.
final class AppDelegate: NSObject, NSApplicationDelegate {
    let controller = Controller()
    private var item: NSStatusItem!
    private var hotkey: Hotkey?
    private var signalSources: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        controller.onChange = { [weak self] in self?.redraw() }
        hotkey = Hotkey(keyCode: UInt32(kVK_ANSI_P), modifiers: UInt32(cmdKey | optionKey | controlKey)) { [weak self] in
            self?.controller.togglePause()
        }
        listen(SIGTERM) { [weak self] in self?.quit() }
        listen(SIGINT) { [weak self] in self?.quit() }
        listen(SIGUSR1) { [weak self] in self?.controller.rotate() }
        controller.boot()
        redraw()
    }

    private func listen(_ sig: Int32, _ handler: @escaping () -> Void) {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        source.setEventHandler(handler: handler)
        source.resume()
        signalSources.append(source)
    }

    private func redraw() {
        let phase = controller.phase
        let mark: String
        switch phase {
        case .recording: mark = "●"
        case .needsPermission, .settingsError, .diskFull, .blocked: mark = "⚠︎"
        default: mark = "○"
        }
        let color: NSColor = phase == .recording ? .systemRed : .labelColor
        item.button?.attributedTitle = NSAttributedString(
            string: mark, attributes: [.foregroundColor: color, .font: NSFont.menuBarFont(ofSize: 0)]
        )
        item.button?.toolTip = "Synap Recorder: \(statusLine())"

        let menu = NSMenu()
        menu.addItem(withTitle: statusLine(), action: nil, keyEquivalent: "").isEnabled = false
        if let problem = controller.problem, controller.phase != .recording {
            menu.addItem(withTitle: problem, action: nil, keyEquivalent: "").isEnabled = false
        }
        menu.addItem(.separator())
        let pause = NSMenuItem(
            title: controller.isUserPaused ? "Resume recording" : "Pause recording (⌃⌥⌘P)",
            action: #selector(togglePause), keyEquivalent: ""
        )
        pause.target = self
        menu.addItem(pause)
        if phase == .needsPermission {
            let settings = NSMenuItem(title: "Allow Screen Recording…", action: #selector(openPrivacy), keyEquivalent: "")
            settings.target = self
            menu.addItem(settings)
        }
        let outbox = NSMenuItem(title: "Show clips in Finder", action: #selector(showClips), keyEquivalent: "")
        outbox.target = self
        menu.addItem(outbox)
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit Synap Recorder", action: #selector(quitFromMenu), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)
        item.menu = menu
    }

    private func statusLine() -> String {
        switch controller.phase {
        case .recording: return "Recording \(controller.currentApp ?? "")"
        case .paused: return "Paused: \(controller.currentApp ?? "") is not in front"
        case .off: return "Paused by you"
        case .needsPermission: return "Needs Screen Recording permission"
        case .settingsError: return "Recording nothing: the settings file is not valid"
        case .diskFull: return "Recording nothing: too little room"
        case .blocked: return "Recording nothing"
        case .screenLocked: return "Screen locked"
        case .idle: return controller.problem == nil ? "Waiting for an app on your list" : "Recording nothing"
        }
    }

    @objc private func togglePause() { controller.togglePause() }

    @objc private func openPrivacy() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func showClips() {
        NSWorkspace.shared.open(controller.clipsFolder)
    }

    @objc private func quitFromMenu() { quit() }

    private func quit() {
        controller.shutdown {
            NSApp.terminate(nil)
        }
    }
}

/// A global hotkey through Carbon's RegisterEventHotKey: no Accessibility
/// permission needed (an NSEvent global monitor would need it).
final class Hotkey {
    private var ref: EventHotKeyRef?
    private static var action: (() -> Void)?

    init?(keyCode: UInt32, modifiers: UInt32, action: @escaping () -> Void) {
        Hotkey.action = action
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            DispatchQueue.main.async { Hotkey.action?() }
            return noErr
        }, 1, &spec, nil, nil)
        guard installed == noErr else { return nil }
        let id = EventHotKeyID(signature: OSType(0x5352_4543), id: 1) // "SREC"
        let status = RegisterEventHotKey(keyCode, modifiers, id, GetApplicationEventTarget(), 0, &ref)
        guard status == noErr else {
            appendLog("the pause hotkey ⌃⌥⌘P is taken by another app (status \(status))")
            return nil
        }
    }
}

// Files are this user's only (clips, info files, state, logs).
umask(0o077)

// Command-line forms, answered before the lock (the login item and the
// recipes run the same binary):
//   --version              the version, for the capability's check
//   list-apps              the apps a person can choose, as JSON (recipe list-apps), browsers tagged "browser"
//   --settings <file>      the capability's settings file (the login item passes
//                          {tools}/screen-recorder/settings.json)
//   --root … recipe …      the library recipes: the capability's engine is this
//                          app on a Mac and screenlib on a library computer
//                          (one bin, `recorder`, per system); a Mac holds no
//                          library, so it refuses them in screenlib's JSON shape.
var arguments = Array(CommandLine.arguments.dropFirst())
if arguments.first == "--version" {
    print(recorderVersion)
    exit(0)
}
if arguments.first == "--root" || arguments.first == "recipe" {
    print(#"{"error": "this Mac holds no screen library: Synap Recorder sends its clips to one, searched on the library's own computer"}"#)
    exit(2)
}
if arguments.first == "list-apps" || arguments.first == "--list-apps" {
    let found = installedApps()
    let icons = Dictionary(found.map { ($0.bundleId, $0.path) }, uniquingKeysWith: { first, _ in first })
    var undrawn = 0
    let choices = appChoices(found.map { (bundleId: $0.bundleId, name: $0.name) }, browsers: browserBundleIds()).map { c -> AppChoice in
        var c = c
        if let p = icons[c.value] {
            c.icon = appIcon(atPath: p)
            if c.icon == nil { undrawn += 1 }
        }
        return c
    }
    // Said on stderr (the runner's answer is stdout only): an icon that could not be drawn is listed without one.
    if undrawn > 0 { FileHandle.standardError.write(Data("synap-recorder list-apps: \(undrawn) icon(s) could not be drawn\n".utf8)) }
    FileHandle.standardOutput.write(appChoicesJSON(choices))
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(0)
}
while !arguments.isEmpty {
    let flag = arguments.removeFirst()
    if flag == "--settings", let file = arguments.first, file.hasPrefix("/") {
        arguments.removeFirst()
        RecorderPaths.current.toolSettingsOverride = URL(fileURLWithPath: file)
    } else if flag.hasPrefix("-psn_") {
        // Finder's process serial number, when the app is opened by hand.
    } else {
        FileHandle.standardError.write(Data("synap-recorder: unknown argument \(flag)\n".utf8))
        exit(64)
    }
}
RecorderPaths.current.ensureAppRoot()

// One recorder at a time. The lock lives as long as this process; the kernel
// releases it if the process dies. A copy that finds it held waits up to 30 s
// (an earlier install's recorder finishing its clip while it is retired), then
// quits with a FAILURE code, so launchd (restart on failure) tries again
// instead of reading a clean exit as "stay stopped".
let lockFD = open(RecorderPaths.current.lock.path, O_CREAT | O_RDWR, 0o600)
var locked = lockFD >= 0 && flock(lockFD, LOCK_EX | LOCK_NB) == 0
var lockTries = 0
while !locked && lockFD >= 0 && lockTries < 30 {
    sleep(1)
    lockTries += 1
    locked = flock(lockFD, LOCK_EX | LOCK_NB) == 0
}
if !locked {
    appendLog("another Synap Recorder is running: this copy quits (exit 75, launchd retries)")
    exit(75)
}

let application = NSApplication.shared
let appDelegate = AppDelegate()
application.delegate = appDelegate
application.setActivationPolicy(.accessory)
application.run()

/// An app's icon as the contract's small picture: 32×32 PNG, `data:image/png;base64,…`
/// (about 1 to 3 KB each; `appChoicesJSON` keeps the whole list under the runner's 64 KB).
/// Drawn through Core Graphics into a 32×32 bitmap of its own: no current AppKit context needed
/// (the recipe runs before the app's run loop; recorder 0.3.0's first build drew none that way).
func appIcon(atPath path: String) -> String? {
    let image = NSWorkspace.shared.icon(forFile: path)
    var proposed = NSRect(x: 0, y: 0, width: 32, height: 32)
    guard let cg = image.cgImage(forProposedRect: &proposed, context: nil, hints: nil),
          let ctx = CGContext(data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: 32, height: 32))
    guard let small = ctx.makeImage(),
          let png = NSBitmapImageRep(cgImage: small).representation(using: .png, properties: [:]) else { return nil }
    return "data:image/png;base64," + png.base64EncodedString()
}

/// The apps in /Applications, /Applications/Utilities, /System/Applications
/// (and its Utilities) and ~/Applications: their bundle id, name and bundle path.
func installedApps() -> [(bundleId: String, name: String, path: String)] {
    let fm = FileManager.default
    let dirs = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
                fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
    var found: [(bundleId: String, name: String, path: String)] = []
    for dir in dirs {
        for item in (try? fm.contentsOfDirectory(atPath: dir)) ?? [] where item.hasSuffix(".app") {
            guard let bundle = Bundle(path: "\(dir)/\(item)"), let id = bundle.bundleIdentifier else { continue }
            let name = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                ?? String(item.dropLast(4))
            found.append((id, name, "\(dir)/\(item)"))
        }
    }
    return found
}
