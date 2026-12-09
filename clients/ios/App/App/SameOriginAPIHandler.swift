import Foundation
import WebKit

/// Serves the local bundle's same-origin API contract for the boot with
/// nothing chosen: the shell's one origin is null — the cloud URL is not the
/// user's origin until they sign in — so the id-less resolution probe is
/// answered locally with the union's `empty` arm (the welcome front door),
/// no request ever leaving the device, and every other request is handed to
/// Capacitor's stock asset handler. The webview's own origin serves only
/// baked assets — the SPA fallback would answer a same-origin `/v1` fetch
/// with index markup — so this handler is the mobile shell's half of the
/// contract for that boot.
///
/// Every other Cadet surface keeps the contract one way or another: the web
/// dev server proxies `/v1`, the desktop shell's `app://` protocol handler
/// forwards it, the edge and cloud takeovers route it. Once an origin IS
/// chosen the webview boots it as a network URL — same-origin fetches are
/// plain requests, the origin serves its own bundle, and this handler never
/// runs — so no forwarding machinery exists here at all.
final class SameOriginAPIHandler: NSObject, WKURLSchemeHandler {
    private let wrapped: WKURLSchemeHandler

    init(wrapping: WKURLSchemeHandler) {
        self.wrapped = wrapping
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url,
            let body = Self.emptyResolutionAnswer(path: url.path)
        else {
            wrapped.webView(webView, start: task)
            return
        }
        Self.answer(task, body: body)
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        wrapped.webView(webView, stop: task)
    }

    /// The resolution probe's locally composed answer, or `nil` when the
    /// request isn't the id-less probe. A shell with no chosen origin has a
    /// null selected origin — the cloud URL is not the user's origin until
    /// they sign in — so its resolution is the union's `empty` arm, composed
    /// here without any backend call. The decision is the origin model's
    /// whole footprint in the local boot.
    static func emptyResolutionAnswer(path: String) -> Data? {
        guard path == "/v1/assistant" else {
            return nil
        }
        return Data("{\"status\":\"empty\"}".utf8)
    }

    /// Answer a scheme task locally: a 200 JSON response carrying `body`.
    private static func answer(_ task: WKURLSchemeTask, body: Data) {
        let response = HTTPURLResponse(
            url: task.request.url ?? URL(string: "capacitor://localhost")!,
            statusCode: 200,
            httpVersion: nil,
            headerFields: ["Content-Type": "application/json"]
        )
        if let response {
            task.didReceive(response)
        }
        task.didReceive(body)
        task.didFinish()
    }
}
