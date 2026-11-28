Cadet is a digital assistant optimized for being hostable anywhere and accessible from anywhere. This page breaks down how it all works from the top down.

## The Cadet Ecosystem

There are three core components in the Cadet Ecosystem:

- Clients & Channels - the avenues by which you can interact with a Cadet
- The Operator - the system that manages multiple Cadets through operations like hatching and retiring. Cadet Cloud is an example of an Operator.
- The Cadet itself - the assistant that can be run anywhere, all the time, serving their guardians.

```mermaid
flowchart LR
  classDef clients fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  classDef operator fill:#dcfce7,stroke:#4ade80,color:#14532d
  classDef cadet fill:#fef9c3,stroke:#facc15,color:#713f12

  Clients["Clients"]:::clients
  Channels["Channels"]:::clients
  Operator["Operator"]:::operator
  Cadet1["Cadet 1"]:::cadet
  Cadet2["Cadet 2"]:::cadet
  Cadet3["Cadet 3"]:::cadet

  Clients -.-> Operator
  Channels -.-> Operator
  Operator -.-> Cadet1
  Operator -.-> Cadet2
  Operator -.-> Cadet3
```

## How the Cadet Works

The Cadet body is composed of three separate, yet important subsystems:

- Gateway - Manages all incoming requests to the Cadet. It is the boundary that says what can or cannot speak to the Assistant.
- Assistant - The core model loop and workspace. This is where the Assistant spends the majority of its work.
- Credential Vault - Where all the secrets the Cadet needs to authenticate themselves to external systems.

This separation aims to uphold two crucial invariants:

- the Assistant is unable to edit data in the Gateway directly.
- the Assistant is unable to read the secrets stored in the Credential Vault directly.

Colors on the arrows carry the access meaning:

- red is read/write — the dangerous direction, worth seeing coming
- blue read-only
- violet read-metadata-only
- orange is just traffic movement: packets flowing, no access either way

```mermaid
flowchart LR
  classDef world fill:#f4f4f5,stroke:#a1a1aa,color:#3f3f46
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  classDef assistant fill:#dcfce7,stroke:#4ade80,color:#14532d
  classDef vault fill:#fef9c3,stroke:#facc15,color:#713f12

  World["Outside world"]:::world
  Gateway["Gateway"]:::gateway
  Assistant["Assistant"]:::assistant
  CES["Credential Vault&nbsp;"]:::vault

  World <-.-> Gateway
  Gateway -.-> Assistant
  Assistant -.-> Gateway
  Gateway -.-> CES
  Assistant -.-> CES
  linkStyle 1 stroke:#ef4444
  linkStyle 2 stroke:#3b82f6
  linkStyle 3 stroke:#ef4444
  linkStyle 4 stroke:#a855f7
```

## How the Gateway Works

The Gateway is the front door controlling all of the data that comes from the outside world into the Assistant. It is made up of the following components:

- Web Server - The main listener routing both HTTP and WebSocket connections from the outside world
- IPC Server - The main entrypoint where the Assistant can read data from the Gateway.
- File System - The location where the gateway manages all of its data, including logs and its own SQlite database. A default value of `/gateway-security` that can be overridden with `$GATEWAY_SECURITY_DIR`.
- IPC Clients - How it communicates to the Assistant and the Credential Vault
- Tunnel Client - How it connects directly to the outside world, when not receiving its requests from the Operator.
- Scheduler - A process running routine work that keeps the Gateway healthy.

The arrows keep the access convention from the data-plane diagram above:
red edges write (the Gateway reaching the Assistant, the Credential Vault,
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
```

## How the Assistant Works

The Assistant is where the actual thinking happens: everything the Gateway
admits lands here, and everything the Cadet says or does originates here. It
is made up of the following components:

- Daemon - The process that runs the assistant. It boots the runtime, owns the
  workspace, and keeps the background guards (storage, resource pressure,
  OOM priority) alive.
- Runtime API - The HTTP surface (`/v1`) that desktop and CLI clients talk to,
  and the port the Gateway forwards channel conversations to.
- Conversation Runtime - The core model loop. It assembles the context for a
  turn — actor roles, trust class, onboarding playbooks, memory — calls the
  model, and carries the reply back out to the channel it came from.
- Tools & Approvals - What the model may actually do. Tool execution runs
  through the permission checker, and anything touching the outside world
  gates on guardian approval decisions.
- Skills & Plugins - Packaged capability the loop loads on demand — the
  instructions for a job arrive when the job does, not as permanent prompt.
- Memory - What survives the conversation: workspace files plus retrieval
  workers that feed the next turn's context.
- Workers - Background ticks that keep time: schedules, file watching, and
  health monitoring, each its own tick contract the daemon satisfies.
- IPC Clients - How it reaches the Gateway and the Credential Vault.

The arrows keep the access convention from the diagrams above: red edges
write (hand-offs into the model loop, tool execution, the runtime and the
daemon writing the workspace, the Gateway delivering events in, the daemon
booting its surfaces), blue edges are read-backs (skills and memory feeding
the next turn, the Assistant reading Gateway state), violet edges are
metadata only (credential handles and results — the one direction the secrecy
invariant buys), and orange edges are just traffic moving through — channel
and client requests arriving through the Gateway, and the vault's
authenticated operations reaching the outside world.

```mermaid
flowchart LR
  classDef world fill:#f4f4f5,stroke:#a1a1aa,color:#3f3f46
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  classDef vault fill:#fef9c3,stroke:#facc15,color:#713f12
  classDef store fill:#f5f5f4,stroke:#a8a29e,color:#44403c

  subgraph assistantBox["Assistant"]
    style assistantBox fill:#dcfce7,stroke:#4ade80,color:#14532d
    Daemon["Daemon"]
    RuntimeApi["Runtime API"]
    ConversationRuntime["Conversation Runtime"]
    Tools["Tools & Approvals"]
    Skills["Skills & Plugins"]
    Memory["Memory"]
    Workers["Workers"]
    IpcClients["IPC Clients"]
    Workspace[("Workspace")]
  end

  Gateway["Gateway"]:::gateway
  CES["Credential Vault&nbsp;"]:::vault
  World["Outside world"]:::world

  Gateway -.-> RuntimeApi
  RuntimeApi -.-> ConversationRuntime
  ConversationRuntime -.-> Tools
  Skills -.-> ConversationRuntime
  ConversationRuntime -.-> Memory
  Memory -.-> ConversationRuntime
  ConversationRuntime -.-> Workspace
  Workers -.-> ConversationRuntime
  Gateway -.-> IpcClients
  IpcClients -.-> Gateway
  IpcClients -.-> CES
  CES -.-> World
  Daemon -.-> RuntimeApi
  linkStyle 1,2,6,7,8,12 stroke:#ef4444
  linkStyle 3,5,9 stroke:#3b82f6
  linkStyle 10 stroke:#a855f7
  linkStyle 0,11 stroke:#f97316
```

## How the Credential Vault Works

The Credential Vault — the Credential Execution Service — is the sidecar
that holds every secret the Cadet uses to authenticate itself to external
systems, and the only component trusted to materialize one. It is made up of
the following components:

- RPC Server - The boundary the Assistant talks to. Locally it is a child
  process over stdio; in the cloud it is a sidecar reached over a Unix
  socket. Either way the request in is a credential handle, and the result
  back is a sanitized outcome — never the secret.
- Grants - Which credentials are authorized for use, and under what
  constraints. Grant state is owned by the vault; the Assistant can ask for
  an operation, not for a grant.
- Credential Store - The encrypted secrets themselves. They are materialized
  only inside the vault's own process.
- Materializers - The executors that inject a credential at the moment an
  operation runs: environment variables for a shell command, auth headers
  for an HTTP request.
- Audit Log - Which credentials were materialized, when, by whom, and for
  what purpose.

The arrows keep the access convention from the diagrams above: red edges are
the dangerous direction (the vault reading a secret out of its own store to
materialize it, and the records it writes about having done so), blue edges
are read-backs (a request being checked against its grant), violet edges are
metadata only (the Assistant's execution requests and the results that come
back), and orange edges are just traffic moving through — the authenticated
operation reaching the outside world.

```mermaid
flowchart LR
  classDef world fill:#f4f4f5,stroke:#a1a1aa,color:#3f3f46
  classDef assistant fill:#dcfce7,stroke:#4ade80,color:#14532d
  classDef store fill:#f5f5f4,stroke:#a8a29e,color:#44403c

  subgraph cesBox["Credential Vault"]
    style cesBox fill:#fef9c3,stroke:#facc15,color:#713f12
    RpcServer["RPC Server"]
    Grants["Grants"]
    CredentialStore[("Credential Store")]
    Materializers["Materializers"]
    AuditLog["Audit Log"]
  end

  Assistant["Assistant"]:::assistant
  World["Outside world"]:::world

  Assistant -.-> RpcServer
  Grants -.-> RpcServer
  RpcServer -.-> Materializers
  CredentialStore -.-> Materializers
  Materializers -.-> World
  RpcServer -.-> AuditLog
  linkStyle 0 stroke:#a855f7
  linkStyle 1 stroke:#3b82f6
  linkStyle 2,3,5 stroke:#ef4444
  linkStyle 4 stroke:#f97316
```
