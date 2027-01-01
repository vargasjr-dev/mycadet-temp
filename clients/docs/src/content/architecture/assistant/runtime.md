The Assistant Runtime Server handles HTTP requests and WebSocket connections. The [Gateway](/docs/architecture/gateway) authenticates incoming requests and forwards them to the server over IPv4 loopback.

- Server - Listens on `127.0.0.1` at the port set by `RUNTIME_HTTP_PORT` (default `7821`). It returns `503` for new requests during shutdown.
- HTTP - Handles each request, including WebSocket upgrades, by matching a route and running middleware.
- Matching - Looks up the method and path in the route registry. Most API paths accept an optional `/v1/` prefix. The public probes `/healthz` and `/readyz` match exact paths.
- Middleware - Starts request logging, checks database readiness, then checks identity before passing the request to a handler. Route settings allow exceptions such as probes during migrations.
- Logging - Records the outcome of a request, including a rejection by another middleware. The public probes skip logging.
- Authentication - Validates the identity forwarded by the Gateway for protected requests. WebSocket upgrades also require an allowed peer and origin and the Gateway’s service identity.
- Route Handlers - Run the matched operation after permission checks. An authenticated request with no matching route returns `404`.
- WebSocket - Dispatches open, message and close events to the connection’s stream session after a successful upgrade.
- Stream Sessions - Handle messages and connection cleanup for call audio, speech recognition, live voice and desktop sharing.

```mermaid
%%{init: {"themeCSS": ".cluster-label text { fill: #14532d !important; }", "htmlLabels": false, "flowchart": {"htmlLabels": false, "nodeSpacing": 16, "rankSpacing": 32, "padding": 10}}}%%
flowchart TB
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  Gateway["Gateway"]:::gateway

  subgraph runtime["Runtime Server"]
    style runtime fill:#dcfce7,stroke:#4ade80,color:#14532d
    Server["Server"]
    HTTP["HTTP"]
    WebSocket["WebSocket"]
    Matching["Matching"]
    Middleware["Middleware"]
    Logging["Logging"]
    Authentication["Authentication"]
    Handlers["Route Handlers"]
    Sessions["Stream Sessions"]
  end

  Gateway -.-> Server
  Server -.-> HTTP
  Server -.-> WebSocket
  HTTP -.-> Matching
  HTTP -.-> Middleware
  Middleware -.-> Logging
  Middleware -.-> Authentication
  Middleware -.-> Handlers
  WebSocket -.-> Sessions
  linkStyle default stroke:#f97316

  classDef linked text-decoration:underline
  class Gateway linked
  click Gateway href "/docs/architecture/gateway" _self
```
