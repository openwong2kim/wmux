// Request loop: NDJSON on stdin, one request at a time on the main thread.

import AppKit
import ApplicationServices
import ComputerUseCore

/// src/shared/computer/protocol.ts COMPUTER_PROTOCOL_VERSION.
let protocolVersion = 2
/// Longer than main's 5-minute idle timer, so main always closes an idle
/// helper first and never sends a request into one that is exiting.
let idleExitSeconds: TimeInterval = 6 * 60
/// Inside the 15 s main allows getAppState, leaving room for the 2 s
/// screen-recording recheck and the capture.
let walkBudgetSeconds: TimeInterval = 8

let agentActions = [
    "capabilities", "listApps", "listWindows", "getAppState",
    "click", "setValue", "type", "pressKey", "hotkey", "scroll",
    // Optional methods (protocol OPTIONAL_HELPER_METHODS).
    "openApp", "configure", "markerWait", "markerClear",
]

/// Actions that drive the pointer or keyboard: they show the overlay, which
/// fades once they are done.
private let inputMethods: Set<String> = ["click", "type", "pressKey", "hotkey", "scroll"]
/// protocol COMPUTER_CONTROL_ACTIONS.
private let controlMethods = inputMethods.union(["setValue", "openApp"])

@MainActor
final class Server {
    private let snapshots = SnapshotStore()
    private var idleTimer: Timer?

    static var helperVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    }

    /// Permissions are read on every call, never cached, so a grant given
    /// while the helper runs shows up without a restart.
    func capabilities() -> JSON {
        [
            "actions": agentActions,
            "modes": ["ax", "vision", "both"],
            "permissions": [
                "accessibility": Permission.accessibility.granted,
                "screenRecording": Permission.screenRecording.granted,
            ],
            // deferForeground: input methods honour `foreground: 'refuse'`.
            // whenAway: they and openApp honour `awayMs`.
            "input": SkyLight.capabilities.merging(["deferForeground": true, "whenAway": true]) { $1 },
        ]
    }

    func run(lines: AsyncStream<String>) async {
        Wire.send([
            "type": "hello",
            "protocolVersion": protocolVersion,
            "os": "darwin",
            "helperVersion": Self.helperVersion,
            "capabilities": capabilities(),
        ])
        armIdle()
        for await line in lines {
            idleTimer?.invalidate()
            await handle(line)
            armIdle()
        }
        shutdown()
    }

    private func armIdle() {
        idleTimer?.invalidate()
        // Main keeps it too: the person may be away for hours.
        if AwayFront.shared.used { return }
        idleTimer = Timer.scheduledTimer(withTimeInterval: idleExitSeconds, repeats: false) { _ in
            Wire.log("idle for \(Int(idleExitSeconds)) s; exiting")
            shutdown()
        }
    }

    private func handle(_ line: String) async {
        guard let data = line.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? JSON,
              let idNumber = object["id"] as? NSNumber else {
            // An id-less line cannot be answered without desynchronising main,
            // which kills a helper that replies to an unknown id.
            Wire.log("dropping a malformed request line")
            return
        }
        let id = idNumber.intValue
        let method = object["method"] as? String ?? ""
        let params = object["params"] as? JSON ?? [:]
        let sentBefore = Input.shared.sent
        do {
            let result = try await dispatch(method, params)
            Wire.send(["id": id, "ok": true, "result": result], id: id)
        } catch let error as HelperError {
            Wire.send(["id": id, "ok": false, "error": errorJSON(error.code, error.message, method: method, sentBefore: sentBefore)], id: id)
        } catch {
            Wire.send(["id": id, "ok": false, "error": errorJSON("internal", String(describing: error), method: method, sentBefore: sentBefore)], id: id)
        }
    }

    /// An input action's error says whether it sent anything (protocol
    /// ActionDisposition): main may retry only a `not_delivered` one.
    private func errorJSON(_ code: String, _ message: String, method: String, sentBefore: Int) -> JSON {
        var error: JSON = ["code": code, "message": message]
        if controlMethods.contains(method) {
            error["disposition"] = Input.shared.sent == sentBefore ? "not_delivered" : "delivered_unverified"
        }
        return error
    }

    private func dispatch(_ method: String, _ p: JSON) async throws -> Any {
        // Never type into the lock screen, and say why windows "vanished".
        // The overlay-only methods too: they send no input.
        if !["capabilities", "listApps", "releaseInput", "configure", "markerWait", "markerClear"].contains(method) {
            try Session.requireUnlocked()
        }
        // The agent this request is drawn for (protocol `marker`); without
        // one, the default marker.
        let marker = AgentMarker(wire: p["marker"])
        if controlMethods.contains(method) {
            try AwayFront.shared.begin(p, mayTakeFront: p.string("foreground") != "refuse")
        }
        defer { if controlMethods.contains(method) { AwayFront.shared.end() } }
        if inputMethods.contains(method) {
            defer { Overlay.shared.scheduleFade(marker.id) }
            return try await dispatchInput(method, p, marker)
        }
        switch method {
        case "capabilities":
            return capabilities()
        case "listApps":
            return Apps.listApps()
        case "listWindows":
            try await Permissions.require(.accessibility)
            return try Apps.listWindows(app: p.string("app"))
        case "resolveTarget":
            try await Permissions.require(.accessibility)
            let (app, window) = try Apps.resolveTarget(app: try p.requireString("app"), window: p.string("window"))
            return ["app": app.json, "window": window.json(appId: app.id, pid: app.pid)]
        case "getAppState":
            return try await getAppState(p)
        case "setValue":
            try await Permissions.require(.accessibility)
            defer { Overlay.shared.scheduleFade(marker.id) }
            return try await Actions.setValue(p, snapshots, marker)
        case "openApp":
            try await Permissions.require(.accessibility)
            return try await OpenApp.open(try p.requireString("app"))
        case "configure":
            guard let overlay = p.bool("overlay") else { throw HelperError("invalid_argument", "overlay must be a boolean") }
            Overlay.shared.setEnabled(overlay)
            return ["ok": true]
        case "markerWait":
            try markerWait(p, marker)
            return ["ok": true]
        case "markerClear":
            guard let id = p.string("id"), !id.isEmpty else { throw HelperError("invalid_argument", "id must be a non-empty string") }
            Overlay.shared.clear(id)
            return ["ok": true]
        case "releaseInput":
            // What main sends on the stop key: the overlay goes at once too.
            Overlay.shared.hide()
            AwayFront.shared.back()
            return ["released": try releaseInput(p)]
        default:
            throw HelperError("action_not_supported", "unknown method \"\(method.prefix(40))\"")
        }
    }

    private func dispatchInput(_ method: String, _ p: JSON, _ marker: AgentMarker) async throws -> Any {
        try await Permissions.require(.accessibility)
        switch method {
        case "click": return try await Actions.click(p, snapshots, marker)
        case "type": return try await Actions.type(p, snapshots, marker)
        case "pressKey": return try await Actions.pressKey(p, snapshots, marker)
        case "hotkey": return try await Actions.hotkey(p, snapshots, marker)
        default: return try await Actions.scroll(p, snapshots, marker)
        }
    }

    /// markerWait `{marker, pid, windowId, waitingFor}`: the marker waits on
    /// that window (dimmed) until its next action, markerClear, or 15 s
    /// (Overlay.wait). The frame comes from the window list, which needs no
    /// grant. A window that is not on screen, or not `pid`'s, draws nothing.
    private func markerWait(_ p: JSON, _ marker: AgentMarker) throws {
        guard let windowID = p.string("windowId"), let number = UInt32(windowID) else {
            throw HelperError("invalid_argument", "windowId must be a window id")
        }
        // Required, so the marker goes only on a window of the app main named.
        guard let pid = p.double("pid").flatMap({ Int32(exactly: $0) }), pid > 0 else {
            throw HelperError("invalid_argument", "pid must be a positive integer")
        }
        guard let window = Focus.windowList().windows.first(where: { $0.windowID == number }),
              window.pid == pid else { return }
        let holder = markerText(p["waitingFor"]) ?? "another agent"
        Overlay.shared.wait(marker, window: window.bounds, windowID: windowID, waitingFor: holder)
    }

    /// releaseInput `{keys?, modifiers?, buttons?}`: what this helper tracked,
    /// plus what main lists from the request that was cut off. With no fields
    /// at all it releases the four modifiers and three mouse buttons.
    private func releaseInput(_ p: JSON) throws -> Bool {
        func names(_ key: String) throws -> [String] {
            guard let v = p[key] else { return [] }
            guard let list = v as? [String] else { throw HelperError("invalid_argument", "\(key) must be a list of names") }
            return list
        }
        var keys = Set<CGKeyCode>()
        for key in try names("keys") {
            guard let code = KeyCodes.keyCode(for: key, layout: Input.shared.layoutKeyCode) else {
                throw HelperError("invalid_argument", "\"\(key.prefix(20))\" is not a canonical key name")
            }
            keys.insert(code)
            // The key may have gone down on the ANSI position before a layout change.
            if let ansi = KeyCodes.keyCode(for: key) { keys.insert(ansi) }
        }
        guard let mods = KeyCodes.orderedModifiers(try names("modifiers")) else {
            throw HelperError("invalid_argument", "modifiers must be ctrl, alt, shift or meta")
        }
        keys.formUnion(mods.map(\.keyCode))
        var buttons: [CGMouseButton] = []
        for button in try names("buttons") {
            switch button {
            case "left": buttons.append(.left)
            case "right": buttons.append(.right)
            case "middle": buttons.append(.center)
            default: throw HelperError("invalid_argument", "buttons must be left, right or middle")
            }
        }
        let listed = p["keys"] != nil || p["modifiers"] != nil || p["buttons"] != nil
        // Nothing known: the modifiers and buttons only, never ordinary keys.
        if !listed {
            keys.formUnion(Input.modifiersAndButtons.keys)
            buttons = [.left, .right, .center]
        }
        return Input.shared.releaseAll(extra: HeldState(keys: keys.sorted()), extraButtons: buttons)
    }

    private func getAppState(_ p: JSON) async throws -> JSON {
        let mode = p.string("mode") ?? "both"
        guard ["ax", "vision", "both"].contains(mode) else {
            throw HelperError("invalid_argument", "mode must be ax, vision or both")
        }
        let maxNodes = min(max(p.int("maxNodes") ?? 800, 1), 800)
        let maxDepth = min(max(p.int("maxDepth") ?? 40, 1), 40)
        // Even vision needs AX: the window is found and addressed through it.
        try await Permissions.require(.accessibility)
        let (app, window) = try Apps.resolveTarget(app: try p.requireString("app"), window: p.string("window"))
        if Apps.enableElectronAccessibility(app) {
            // Chromium builds the tree asynchronously after the switch flips.
            try await Task.sleep(nanoseconds: 300_000_000)
        }

        let snapshotId = snapshots.nextId()
        var out: JSON = [
            "snapshotId": snapshotId,
            "app": app.json,
            "window": window.json(appId: app.id, pid: app.pid),
        ]
        var elements: [WalkedElement<AXUIElement>] = []
        if mode != "vision" {
            let appEl = AX.app(app.pid)
            var roots = [WalkRoot(node: window.element, depth: 0, parentRole: "AXApplication", clip: window.frame)]
            if let menuBar = AX.element(appEl, kAXMenuBarAttribute) {
                roots.append(WalkRoot(node: menuBar, depth: 1, parentRole: "AXApplication"))
            }
            // An open context menu hangs off the application, not the window.
            for child in AX.elements(appEl, kAXChildrenAttribute) where AX.string(child, kAXRoleAttribute) == "AXMenu" {
                roots.append(WalkRoot(node: child, depth: 1, parentRole: "AXApplication"))
            }
            let walk = walkTree(
                source: AXTreeSource(), roots: roots,
                maxNodes: maxNodes, maxDepth: maxDepth, deadline: Date().addingTimeInterval(walkBudgetSeconds)
            )
            elements = walk.elements
            var text = [renderHeader(appName: app.name, pid: app.pid, windowTitle: window.title)] + walk.lines
            if let focused = AX.element(appEl, kAXFocusedUIElementAttribute),
               let index = elements.firstIndex(where: { CFEqual($0.node, focused) }) {
                text.append("Focused: \(index)")
            }
            out["tree"] = text.joined(separator: "\n")
            out["elementCount"] = elements.count
            if walk.truncated { out["truncated"] = true }
        }

        if mode == "ax" {
            out["screenshotStatus"] = ["status": "skipped"]
        } else if try await Permissions.check(.screenRecording) {
            do {
                out["screenshot"] = try await Capture.window(window.windowID)
                out["screenshotStatus"] = ["status": "captured"]
            } catch let error as HelperError {
                out["screenshotStatus"] = ["status": "failed", "error": ["code": error.code, "message": error.message]]
            }
        } else {
            let e = Permission.screenRecording.missingError
            out["screenshotStatus"] = ["status": "failed", "error": ["code": e.code, "message": e.message]]
        }

        snapshots.add(Snapshot(
            id: snapshotId, pid: app.pid, windowID: window.windowID, window: window.element,
            elements: elements, created: Date()
        ))
        return out
    }
}

private let shutdownLock = NSLock()
private var shuttingDown = false

/// The one way out (stdin EOF, idle, SIGTERM/SIGINT/SIGHUP), safe from any
/// thread: stop all posting first (waiting out an in-flight post), then
/// release held input once, then exit. A second caller — EOF racing a signal —
/// parks instead of exiting in the middle of the release.
func shutdown(code: Int32 = 0) -> Never {
    shutdownLock.lock()
    if shuttingDown {
        shutdownLock.unlock()
        while true { pause() }
    }
    shuttingDown = true
    shutdownLock.unlock()
    Input.shared.stopPosting()
    Input.shared.releaseAll(releasing: true)
    AwayFront.shared.back()
    exit(code)
}
