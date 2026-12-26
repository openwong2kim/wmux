// What the helper still does while the screen is locked. macOS then reports no
// windows for any app, and the lock screen owns the keyboard: nothing can be
// looked at or driven. Starting an app needs neither.

public enum LockedScreen {
    static let methods: Set<String> = [
        "capabilities", "listApps", "releaseInput", "configure", "markerWait", "markerClear", "openApp",
    ]

    public static func answers(_ method: String) -> Bool { methods.contains(method) }

    /// openApp behind the lock screen. An app that runs is left alone: opening
    /// it again would send it a reopen event, and main's consent check for a
    /// running app needs a window, so it has not asked the person.
    public static func open<App>(running: App?, launch: () async throws -> App) async throws -> (app: App, note: String) {
        if let running { return (running, "It is running already. \(windowsLater)") }
        return (try await launch(), "It was started. \(windowsLater)")
    }

    static let windowsLater = "The screen is locked: its windows can be seen and used once the person unlocks it."
}
