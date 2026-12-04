import AppKit
import Carbon.HIToolbox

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
        case .needsPermission, .settingsError, .diskFull: mark = "⚠︎"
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
        let paths = RecorderPaths.current
        let folder = controller.settings.mode == "buffer" ? paths.buffer : paths.outbox
        NSWorkspace.shared.open(folder)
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
RecorderPaths.current.ensure()

// One recorder at a time: a second copy (opened by hand while launchd runs
// one) quits before it touches anything. The lock lives as long as this
// process; the kernel releases it if the process dies.
let lockFD = open(RecorderPaths.current.lock.path, O_CREAT | O_RDWR, 0o600)
if lockFD < 0 || flock(lockFD, LOCK_EX | LOCK_NB) != 0 {
    appendLog("another Synap Recorder is running: this copy quits")
    exit(0)
}

let application = NSApplication.shared
let appDelegate = AppDelegate()
application.delegate = appDelegate
application.setActivationPolicy(.accessory)
application.run()
