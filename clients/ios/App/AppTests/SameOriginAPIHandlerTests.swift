import XCTest

final class SameOriginAPIHandlerTests: XCTestCase {
    // ── emptyResolutionAnswer — the no-origin composition ──────────────────

    func testComposesEmptyForTheResolutionProbeWithoutAnOrigin() throws {
        let answer = try XCTUnwrap(
            SameOriginAPIHandler.emptyResolutionAnswer(path: "/v1/assistant")
        )
        XCTAssertEqual(String(data: answer, encoding: .utf8), "{\"status\":\"empty\"}")
    }

    func testLeavesEveryOtherPathToTheStockHandler() throws {
        XCTAssertNil(
            SameOriginAPIHandler.emptyResolutionAnswer(path: "/v1/assistants/")
        )
        XCTAssertNil(
            SameOriginAPIHandler.emptyResolutionAnswer(path: "/v1/assistant/abc/")
        )
        XCTAssertNil(
            SameOriginAPIHandler.emptyResolutionAnswer(path: "/web/assistant")
        )
    }
}
