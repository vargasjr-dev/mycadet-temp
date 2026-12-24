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

The arrows use the same colors as the [Cadet diagram](/docs/architecture/cadet). Red edges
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

  click Gateway href "/docs/architecture/gateway" _self
  click CES href "/docs/architecture/credential-vault" _self
```

[← Back to the Cadet diagram](/docs/architecture/cadet)
