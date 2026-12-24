The Gateway is the front door controlling all of the data that comes from the outside world into the Assistant. It is made up of the following components:

- Web Server - The main listener routing both HTTP and WebSocket connections from the outside world
- IPC Server - The main entrypoint where the Assistant can read data from the Gateway.
- File System - The location where the gateway manages all of its data, including logs and its own SQlite database. A default value of `/gateway-security` that can be overridden with `$GATEWAY_SECURITY_DIR`.
- IPC Clients - How it communicates to the Assistant and the Credential Vault
- Tunnel Client - How it connects directly to the outside world, when not receiving its requests from the Operator.
- Scheduler - A process running routine work that keeps the Gateway healthy.

The arrows use the same colors as the [Cadet diagram](/docs/architecture/cadet).
Red edges write (the Gateway reaching the Assistant, the Credential Vault,
and its own file system), blue edges are the Assistant reading back, and
orange edges are just traffic moving through — the Operator forwarding
requests to the Web Server, the Tunnel Client dialing out to the Tunnel and
handing what comes back to the Web Server.

```mermaid
flowchart LR
  classDef world fill:#f4f4f5,stroke:#a1a1aa,color:#3f3f46
  classDef assistant fill:#dcfce7,stroke:#4ade80,color:#14532d
  classDef vault fill:#fef9c3,stroke:#facc15,color:#713f12
  classDef store fill:#f5f5f4,stroke:#a8a29e,color:#44403c

  subgraph gatewayBox["Gateway"]
    style gatewayBox fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
    WebServer["Web Server"]
    IpcServer["IPC Server"]
    IpcClients["IPC Clients"]
    TunnelClient["Tunnel Client"]
    SecurityDir[("File System")]
    Scheduler["Scheduler"]
  end

  Operator["Operator"]:::world
  Tunnel["Tunnel"]:::world
  Assistant["Assistant"]:::assistant
  CES["Credential Vault&nbsp;"]:::vault

  Operator -.-> WebServer
  WebServer -.-> IpcClients
  Assistant -.-> IpcServer
  IpcClients -.-> Assistant
  IpcClients -.-> CES
  TunnelClient -.-> Tunnel
  TunnelClient -.-> WebServer
  WebServer -.-> SecurityDir
  IpcServer -.-> SecurityDir
  Scheduler -.-> SecurityDir
  linkStyle 0,5,6 stroke:#f97316
  linkStyle 1,3,4,7,9 stroke:#ef4444
  linkStyle 2,8 stroke:#3b82f6

  click Assistant href "/docs/architecture/assistant" _self
  click CES href "/docs/architecture/credential-vault" _self
```

[← Back to the Cadet diagram](/docs/architecture/cadet)
