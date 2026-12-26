import XCTest
@testable import ComputerUseCore

final class LockedScreenTests: XCTestCase {
    func testOnlyMethodsThatNeedNoWindowAnswer() {
        XCTAssertTrue(LockedScreen.answers("openApp"))
        for method in ["listWindows", "resolveTarget", "getAppState", "setValue", "click", "type", "pressKey", "hotkey", "scroll", "", "nope"] {
            XCTAssertFalse(LockedScreen.answers(method), method)
        }
    }

    func testStartsAnAppThatDoesNotRun() async throws {
        var launches = 0
        let opened = try await LockedScreen.open(running: nil) { launches += 1; return "Notes" }
        XCTAssertEqual(launches, 1)
        XCTAssertEqual(opened.app, "Notes")
        XCTAssertEqual(opened.note, "It was started. The screen is locked: its windows can be seen and used once the person unlocks it.")
    }

    func testLeavesARunningAppAlone() async throws {
        let opened = try await LockedScreen.open(running: "Notes") { XCTFail("launched"); return "again" }
        XCTAssertEqual(opened.app, "Notes")
        XCTAssertTrue(opened.note.hasPrefix("It is running already."))
    }

    func testAFailedLaunchIsNotAnAnswer() async {
        struct Refused: Error {}
        do {
            _ = try await LockedScreen.open(running: String?.none) { throw Refused() }
            XCTFail("answered")
        } catch { XCTAssertTrue(error is Refused) }
    }
}
