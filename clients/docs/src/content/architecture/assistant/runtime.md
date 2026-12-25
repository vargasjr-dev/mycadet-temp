The Assistant Runtime Server handles HTTP requests and WebSocket connections. The [Gateway](/docs/architecture/gateway) authenticates incoming requests and forwards them to the server over IPv4 loopback.

- Bun Server - Listens on `127.0.0.1` at the port set by `RUNTIME_HTTP_PORT` (default `7821`). It returns `503` for new requests during shutdown.
- `fetch` - Handles every HTTP request, including WebSocket upgrade requests. It routes health checks directly and sends other requests through the middleware.
- `websocket` - Handles open, message and close events after a successful upgrade. It dispatches each event to the stream session for that connection.
- Health Checks - `GET /healthz` reports whether the server is alive. `GET /readyz` reports whether the Assistant is ready to serve traffic. Both skip request logging and the database migration check.
- Request Middleware - Logs other requests and blocks routes that need the database while migrations are in progress.
- WebSocket Upgrades - Check the network peer, origin and forwarded Gateway identity before asking Bun to switch the connection to WebSocket.
- Stream Sessions - Handle messages and connection cleanup for call audio, speech recognition, live voice and desktop sharing.
- Twilio Webhooks - Reject direct voice and call status callbacks with `410 Gone`. The Gateway handles those callbacks.
- Audio Downloads - Serve `GET /v1/audio/:audioId` directly, before the forwarded identity check.
- Forwarded Identity - Reads the caller identity supplied by the Gateway. Missing or invalid identity headers result in `401 Unauthorized`.
- HTTP Router - Matches the method and path against registered routes, checks the caller's permissions and invokes the handler. This includes the `/v1` API, user routes under `/x` and shared apps under `/pages`.

```mermaid
%%{init: {"themeCSS": ".cluster-label text { fill: #14532d !important; }", "htmlLabels": false, "flowchart": {"htmlLabels": false, "nodeSpacing": 16, "rankSpacing": 32, "padding": 10}}}%%
flowchart TB
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  Gateway["Gateway"]:::gateway

  subgraph runtime["Runtime Server"]
    style runtime fill:#dcfce7,stroke:#4ade80,color:#14532d
    BunServer["Bun Server"]
    Fetch["fetch"]
    Socket["websocket"]
    Health["Health Checks"]
    Middleware["Request Middleware"]
    Upgrade["WebSocket Upgrades"]
    Sessions["Stream Sessions"]
    Twilio["Twilio Webhooks"]
    Audio["Audio Downloads"]
    Identity["Forwarded Identity"]
    Router["HTTP Router"]
  end

  Gateway -.-> BunServer
  BunServer -.-> Fetch
  BunServer -.-> Socket
  Fetch -.-> Health
  Fetch -.-> Middleware
  Middleware -.-> Upgrade
  Socket -.-> Sessions
  Middleware -.-> Twilio
  Middleware -.-> Audio
  Middleware -.-> Identity
  Identity -.-> Router
  linkStyle 0,1,2,4,5,6,7,9,10 stroke:#f97316
  linkStyle 3,8 stroke:#3b82f6

  classDef linked text-decoration:underline
  class Gateway linked
  click Gateway href "/docs/architecture/gateway" _self
```
