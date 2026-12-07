import Foundation
import WebKit

/// Serves the baked web bundle's same-origin API contract: requests under
/// `/v1/` are forwarded over URLSession to the environment's control-plane
/// base — the baked config's `cloudUrl` (the cloud web origin; local dials
/// the control-plane default) — and every other request is handed to
/// Capacitor's stock asset handler.
///
/// The same forwarding carries the assistant surface's bundle mount: the
/// app shell iframes the web bundle at `/web/assistant/*`, and the web
/// build's hashed assets load from `/assistant/assets/*` (its vite base —
/// the desktop shell's `app://` handler maps the same pair). Without the
/// forward, the stock handler's SPA fallback would answer the frame's
/// document with the STANDALONE bundle, whose router has no `/web` routes —
/// the frame 404s inside itself.
///
/// Every other Cadet surface keeps this contract one way or another: the
/// web dev server proxies `/v1`, the desktop shell's `app://` protocol
/// handler forwards it, the edge and cloud takeovers route it. The mobile
/// webview's own origin serves only baked assets — the SPA fallback would
/// answer a same-origin `/v1` fetch with index markup — so this handler is
/// the mobile shell's half of the contract.
///
/// Session state rides `HTTPCookieStorage.shared`, explicitly: every
/// forwarded response's `Set-Cookie` headers are parsed and stored against
/// the TARGET origin (the store URLSession would populate implicitly, made
/// explicit so the contract is testable and survives response shapes the
/// implicit path misses — redirects, unusual status codes), and every
/// forward re-attaches the stored cookies for its target in the `Cookie`
/// header. The scheme task has no cookie jar of its own, so the web layer
/// must not expect `document.cookie` to see API session cookies — its
/// fetches carry `credentials: "include"`, and this handler owns the jar.
final class SameOriginAPIHandler: NSObject, WKURLSchemeHandler {
    private let wrapped: WKURLSchemeHandler
    private let base: URL?
    private let session: URLSession
    private let forwardDelegate: ForwardDelegate

    /// Streaming delivery needs delegate callbacks — the completion-handler
    /// API buffers the whole body and fires once at the end, which would
    /// hold an SSE stream (the assistant's `/v1/…/events/` subscription)
    /// open with nothing delivered until the connection closes. The shared
    /// session can't take a delegate after creation, so the handler owns
    /// one built on the injected session's configuration; a `nil` queue
    /// serializes the delegate callbacks. The caller supplies the configured
    /// self-hosted origin (the app target reads it — this file compiles
    /// host-less in the test bundle without it).
    init(
        wrapping: WKURLSchemeHandler,
        base: URL?,
        configuredURL: URL? = nil,
        session: URLSession = .shared
    ) {
        self.wrapped = wrapping
        self.base = base
        self.forwardDelegate = ForwardDelegate(configuredURL: configuredURL)
        self.session = URLSession(
            configuration: session.configuration,
            delegate: forwardDelegate,
            delegateQueue: nil
        )
        super.init()
    }

    deinit {
        session.finishTasksAndInvalidate()
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url,
              let base,
              Self.isForwardedPath(url.path),
              let request = Self.forwardedRequest(for: task.request, to: base),
              let target = request.url
        else {
            wrapped.webView(webView, start: task)
            return
        }
        let dataTask = session.dataTask(with: request)
        forwardDelegate.start(dataTask, schemeTask: task, target: target)
        dataTask.resume()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        // A forwarded task never reaches the wrapped handler's stop — it
        // never saw that task start. Dropping the forward first turns every
        // later delegate callback into a no-op: a task WebKit stopped may
        // not be told anything further, and the cancelled transfer's own
        // completion is one of them.
        if !forwardDelegate.stop(task) {
            wrapped.webView(webView, stop: task)
        }
    }

    /// The path prefixes the frame contract forwards to the base. `/v1` is
    /// the API surface. `/web` is the assistant surface's document mount —
    /// the app shell iframes the web bundle there — and
    /// `/assistant/assets/` is the web build's vite base, the prefix its
    /// hashed asset URLs carry regardless of the mount that served the
    /// document. Everything else stays local: the shell's origin serves
    /// only baked assets, and the stock handler's SPA fallback must keep
    /// answering the shell's own document routes (`/assistant` included —
    /// the assets arm deliberately sits one segment deeper).
    ///
    /// This prefix set is the shell's whole coupling to the web bundle's
    /// shape: today the forward simply rides the base's current `/web`
    /// mount. When the assistant's version picks the dist, the resolution
    /// changes HERE and in the base — the routing shape stays.
    static func isForwardedPath(_ path: String) -> Bool {
        path.hasPrefix("/v1")
            || path.hasPrefix("/web/")
            || path.hasPrefix("/assistant/assets/")
    }

    /// The resolution probe's locally composed answer, or `nil` when the
    /// forward should stand. The baked cloud base serves the local-bundle
    /// boot, and the cloud's auth verdict is not the shell's truth: the
    /// cloud URL is not the user's selected origin until they log in, so a
    /// fresh device (no configured self-hosted origin) has a null choice —
    /// the resolution union's `empty` arm, not a pairing problem. A logged
    /// -in cloud session's resolution (ready/selection) never 401s and
    /// passes through; a configured origin's boot doesn't route here at
    /// all (the webview loads that origin as a network URL). The caller
    /// supplies the configured origin so this stays Foundation-only (the
    /// host-less test bundle compiles this file without the app target).
    static func composedResolutionAnswer(
        requestURL: URL?,
        statusCode: Int,
        configuredURL: URL?
    ) -> Data? {
        guard statusCode == 401,
            configuredURL == nil,
            let url = requestURL,
            url.path == "/v1/assistant"
        else {
            return nil
        }
        return Data("{\"status\":\"empty\"}".utf8)
    }

    /// Persist the response's cookies against the TARGET origin — the jar
    /// the next forward reads. Parsed from the raw header fields rather
    /// than left to URLSession's implicit path so the storage contract is
    /// explicit and test-injectable through `HTTPCookieStorage.shared`.
    static func storeCookies(from response: HTTPURLResponse, for target: URL) {
        let headerFields = response.allHeaderFields
        guard
            let fields = headerFields as? [String: String],
            !fields.isEmpty
        else {
            return
        }
        let tlsTarget = target.scheme?.lowercased() == "https"
        // The cookie parser applies the browser setter policy and drops
        // `Secure` cookies for insecure URLs outright — so on a plain-http
        // target the gateway's session cookies never reach the jar at all
        // (the post-pairing 401). Parse against the target's TLS twin and
        // let `replayable` carry the transport adjustment onto the rebuilt
        // cookie instead.
        let parseTarget = tlsTarget ? target : Self.tlsTwin(of: target)
        let cookies = HTTPCookie
            .cookies(withResponseHeaderFields: fields, for: parseTarget)
            .map { Self.replayable($0, overTLS: tlsTarget) }
        guard !cookies.isEmpty else {
            return
        }
        HTTPCookieStorage.shared.setCookies(cookies, for: target, mainDocumentURL: target)
    }

    private static func tlsTwin(of url: URL) -> URL {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.scheme = "https"
        return components?.url ?? url
    }

    /// A `Secure` cookie never matches an http URL on the jar's read side —
    /// plain RFC semantics, no exceptions. The gateway stamps `Secure`
    /// unconditionally (the cloud's https origin needs it), including on
    /// its plain-http local loopback, where a real browser still replays
    /// the cookie because `http://localhost` is a trustworthy context. The
    /// forwarder owns the jar for this transport and the server set these
    /// cookies over it, so store them with the transport's actual scheme:
    /// `Secure` kept for https targets, dropped otherwise — replaying to
    /// the host that set the cookie over the transport that carried it
    /// cannot leak it anywhere it has not already traveled.
    private static func replayable(_ cookie: HTTPCookie, overTLS: Bool) -> HTTPCookie {
        guard !overTLS, cookie.isSecure else {
            return cookie
        }
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: cookie.name,
            .value: cookie.value,
            .domain: cookie.domain,
            .path: cookie.path,
        ]
        if let expires = cookie.expiresDate {
            properties[.expires] = expires
        }
        return HTTPCookie(properties: properties) ?? cookie
    }

    /// The request to fire at the base origin: the task's path and query
    /// re-anchored to the base, method and body preserved, and the
    /// host-identity headers dropped — `Host` is rebuilt by URLSession,
    /// and `Origin`/`Referer` name the webview's scheme origin, which means
    /// nothing to the server. The `Cookie` header is rebuilt from the
    /// shared store for the TARGET origin — the jar this handler's own
    /// `storeCookies` populates — so a session a previous forward earned
    /// rides every subsequent one.
    static func forwardedRequest(for request: URLRequest, to base: URL) -> URLRequest? {
        guard let url = request.url else {
            return nil
        }
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        components?.path = url.path
        components?.query = url.query
        guard let target = components?.url else {
            return nil
        }
        var forwarded = URLRequest(url: target)
        forwarded.httpMethod = request.httpMethod
        forwarded.httpBody = bodyData(of: request)
        if let headers = request.allHTTPHeaderFields {
            let dropped: Set<String> = ["host", "origin", "referer", "cookie"]
            forwarded.allHTTPHeaderFields = headers.filter {
                !dropped.contains($0.key.lowercased())
            }
        }
        if let cookies = HTTPCookieStorage.shared.cookies(for: target), !cookies.isEmpty {
            let header = cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
            forwarded.setValue(header, forHTTPHeaderField: "Cookie")
        }
        return forwarded
    }

    /// Scheme tasks expose request bodies through the body stream — WebKit
    /// does not populate `httpBody` — so drain it when present.
    private static func bodyData(of request: URLRequest) -> Data? {
        if let data = request.httpBody {
            return data
        }
        guard let stream = request.httpBodyStream else {
            return nil
        }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let bufferSize = 16 * 1024
        var buffer = [UInt8](repeating: 0, count: bufferSize)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: bufferSize)
            guard read > 0 else {
                break
            }
            data.append(buffer, count: read)
        }
        return data
    }
}

/// The session delegate that streams each forwarded response into its
/// scheme task as the bytes arrive — the shape an SSE subscription (the
/// assistant's `/v1/…/events/`) needs: frames flow while the stream is
/// open, not once it closes. A separate type because URLSession retains
/// its delegate for the session's lifetime — a delegate-shaped handler
/// would cycle (handler → session → handler) and never deallocate. Owns
/// the live forward table; every callback's body dispatches to main,
/// where the handler's own scheme-task bookkeeping runs.
private final class ForwardDelegate: NSObject, URLSessionDataDelegate {
    private struct Forward {
        let dataTask: URLSessionDataTask
        let schemeTask: WKURLSchemeTask
        let target: URL
    }

    private var forwards: [ObjectIdentifier: Forward] = [:]
    private let configuredURL: URL?

    init(configuredURL: URL?) {
        self.configuredURL = configuredURL
    }

    func start(_ dataTask: URLSessionDataTask, schemeTask: WKURLSchemeTask, target: URL) {
        forwards[ObjectIdentifier(dataTask)] = Forward(
            dataTask: dataTask,
            schemeTask: schemeTask,
            target: target
        )
    }

    /// Drops the forward for a stopped scheme task, cancelling the
    /// transfer; `false` when the task belonged to the wrapped (local) arm.
    func stop(_ schemeTask: WKURLSchemeTask) -> Bool {
        guard let key = forwards.first(where: { $0.value.schemeTask === schemeTask })?.key else {
            return false
        }
        forwards.removeValue(forKey: key)?.dataTask.cancel()
        return true
    }

    // MARK: URLSessionDataDelegate

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        DispatchQueue.main.async {
            guard let forward = self.forwards[ObjectIdentifier(dataTask)],
                  let original = forward.schemeTask.request.url
            else {
                completionHandler(.cancel)
                return
            }
            if let http = response as? HTTPURLResponse {
                SameOriginAPIHandler.storeCookies(from: http, for: forward.target)
                if let body = SameOriginAPIHandler.composedResolutionAnswer(
                    requestURL: original,
                    statusCode: http.statusCode,
                    configuredURL: self.configuredURL
                ) {
                    let answer = HTTPURLResponse(
                        url: original,
                        statusCode: 200,
                        httpVersion: nil,
                        headerFields: ["Content-Type": "application/json"]
                    )
                    forward.schemeTask.didReceive(answer ?? response)
                    forward.schemeTask.didReceive(body)
                    forward.schemeTask.didFinish()
                    self.forwards.removeValue(forKey: ObjectIdentifier(dataTask))
                    completionHandler(.cancel)
                    return
                }
            }
            // Report against the URL the page asked for, not the forwarded
            // one — the web layer validates same-origin responses.
            let outgoing: URLResponse
            if let http = response as? HTTPURLResponse {
                outgoing = HTTPURLResponse(
                    url: original,
                    statusCode: http.statusCode,
                    httpVersion: nil,
                    headerFields: http.allHeaderFields as? [String: String]
                ) ?? response
            } else {
                outgoing = response
            }
            forward.schemeTask.didReceive(outgoing)
            completionHandler(.allow)
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        DispatchQueue.main.async {
            guard let forward = self.forwards[ObjectIdentifier(dataTask)] else {
                return
            }
            forward.schemeTask.didReceive(data)
        }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        DispatchQueue.main.async {
            guard let forward = self.forwards.removeValue(forKey: ObjectIdentifier(task)) else {
                return
            }
            if let error {
                forward.schemeTask.didFailWithError(error)
            } else {
                forward.schemeTask.didFinish()
            }
        }
    }
}
