// "Only when I'm away" (protocol `awayMs`): an agent may use the front while
// the person has not touched the keyboard or the mouse for that long. Its app
// may stay in front afterwards, so this remembers the app and window the
// person left, and gives them the front back at their first input: between two
// actions from a timer, in the middle of one as soon as that has stopped.

import AppKit
import ApplicationServices

final class AwayFront: @unchecked Sendable {
    static let shared = AwayFront()

    private let lock = NSLock()
    /// The app the person left in front, and its window.
    private var person: (pid: pid_t, window: AXUIElement?)?
    private var agents = Set<pid_t>()
    private var timer: DispatchSourceTimer?
    private var seconds: Double = 0
    /// An action runs; `needsAway`: it may use real input, so it stops once the person is back.
    private var acting = false
    private var needsAway = false
    /// An action asked for it once: from then on the helper stays, so that
    /// somebody is there when the person comes back. Main actor only.
    private(set) var used = false

    /// Before an input method or openApp. With the person there: background
    /// input goes on as ever, anything that may take the front is refused.
    func begin(_ p: JSON, mayTakeFront: Bool) throws {
        let wanted = max(0, p.double("awayMs") ?? 0) / 1000
        if wanted > 0 { used = true }
        guard wanted > 0, Input.shared.personAway(for: wanted) else {
            back()
            if wanted > 0, mayTakeFront {
                throw HelperError("front_not_allowed", "the user is at the computer, and lets agents bring windows to the front only when away; nothing was sent")
            }
            return
        }
        lock.lock()
        defer { lock.unlock() }
        seconds = wanted
        acting = true
        needsAway = mayTakeFront
        if let pid = p.object("target")?.int("pid") { agents.insert(pid_t(pid)) }
        guard timer == nil else { return }
        person = NSWorkspace.shared.frontmostApplication.map {
            ($0.processIdentifier, AX.element(AX.app($0.processIdentifier), kAXFocusedWindowAttribute))
        }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 0.05, repeating: 0.05)
        timer.setEventHandler { [weak self] in self?.look() }
        timer.resume()
        self.timer = timer
    }

    /// openApp learns only on the way which app it works in.
    func work(in pid: pid_t) {
        lock.lock()
        defer { lock.unlock() }
        if acting { agents.insert(pid) }
    }

    /// After the action, however it ended.
    func end() {
        lock.lock()
        acting = false
        needsAway = false
        lock.unlock()
        look()
    }

    /// The running action may go on only without the person, and they are back.
    var personIsBack: Bool {
        lock.lock()
        let wanted = needsAway ? seconds : 0
        lock.unlock()
        return wanted > 0 && !Input.shared.personAway(for: wanted)
    }

    /// The running action may go on only without the person.
    var onlyWhileAway: Bool {
        lock.lock()
        defer { lock.unlock() }
        return needsAway
    }

    /// Before real input, and before anything that brings an app forward.
    func require() throws {
        guard personIsBack else { return }
        throw HelperError("front_not_allowed", "the user came back to the computer, and lets agents bring windows to the front only when away, so the step was stopped. Part of it may have arrived: look at the app before going on")
    }

    private func look() {
        lock.lock()
        let idle = timer == nil || acting
        let wanted = seconds
        lock.unlock()
        if !idle, !Input.shared.personAway(for: wanted) { back() }
    }

    /// The person is back, or agents stop working like this: ends the watch
    /// and, if an agent's app is in front, gives the front to the person's window.
    func back() {
        // Behind the lock screen no window can be put in front yet: the timer does it later.
        if Session.isLocked { return }
        lock.lock()
        guard let timer else {
            lock.unlock()
            return
        }
        timer.cancel()
        self.timer = nil
        let theirs = person, worked = agents
        person = nil
        agents = []
        lock.unlock()
        guard let theirs, let front = NSWorkspace.shared.frontmostApplication?.processIdentifier, worked.contains(front) else { return }
        let app = AX.app(theirs.pid)
        if front == theirs.pid {
            // One app for both, such as two browser windows.
            guard let window = theirs.window, let now = AX.element(app, kAXFocusedWindowAttribute), !CFEqual(now, window) else { return }
        }
        if let window = theirs.window {
            AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        }
        NSRunningApplication(processIdentifier: theirs.pid)?.activate()
        AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        Wire.log("away: the person is back; their window has the front again")
    }
}
