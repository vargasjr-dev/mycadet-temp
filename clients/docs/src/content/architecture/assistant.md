Ask your Cadet for a morning briefing in chat, or schedule it for 8 AM. Either way, the Assistant can start a **turn** in a conversation, gather context, call a model, and use tools to prepare the briefing.

The diagram shows how work moves through the Assistant. The daemon coordinates startup and shutdown. Some work runs in separate processes so a long job won’t block incoming messages.

```mermaid
%%{init: {"themeCSS": ".cluster-label text, .edgeLabel text { fill: #14532d !important; } .edgeLabel rect { fill: #dcfce7 !important; }", "htmlLabels": false, "flowchart": {"htmlLabels": false, "nodeSpacing": 16, "rankSpacing": 32, "padding": 10}}}%%
flowchart TB
  classDef world fill:#f4f4f5,stroke:#a1a1aa,color:#3f3f46
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  classDef vault fill:#fef9c3,stroke:#facc15,color:#713f12
  classDef store fill:#f5f5f4,stroke:#a8a29e,color:#44403c

  Gateway["Gateway"]:::gateway
  CLI["Local CLI"]:::world

  subgraph assistantBox["Assistant"]
    style assistantBox fill:#dcfce7,stroke:#4ade80,color:#14532d
    HTTP["HTTP API"]
    Channels["Channels & voice"]
    IPC["CLI socket"]
    Guards["Process supervision"]
    Automation["Automation"]
    Turns["Conversations"]
    Models["Model providers"]
    Tools["Tools & plugins"]
    Runs["Delegated work"]
    Memory["Memory"]
    Workspace[("Workspace")]:::store
    Client["Vault client"]
  end

  Vault["Credential Vault"]:::vault
  Gateway -.-> HTTP
  CLI -.-> IPC
  HTTP -.-> Channels
  HTTP -.-> Turns
  Channels -.-> Turns
  IPC -.-> Turns
  Guards -.->|can pause| Automation
  Automation -.-> Turns
  Turns -.-> Models
  Turns -.-> Tools
  Turns -.-> Workspace
  Turns -.-> Memory
  Memory -.-> Workspace
  Tools -.-> Runs
  Tools -.-> Client
  Client -.-> Vault
  linkStyle 0,1,2,8 stroke:#f97316
  linkStyle 3,4,5,6,7,9,10,13 stroke:#ef4444
  linkStyle 11,12 stroke:#3b82f6
  linkStyle 14,15 stroke:#a855f7

  classDef linked text-decoration:underline
  class Gateway,Automation,Memory,Vault linked
  click Gateway href "/docs/architecture/gateway" _self
  click Vault href "/docs/architecture/credential-vault" _self
  click Memory href "/docs/developer-guide/internals/memory" _self
  click Automation href "/docs/developer-guide/internals/scheduling" _self
```

As in the [Cadet diagram](/docs/architecture/cadet), orange marks traffic, red marks work that can change state, blue marks reads, and violet marks credential handles and results.

## Where does work come from?

- **HTTP API** receives requests and WebSocket connections through the [Gateway](/docs/architecture/gateway). It can hand custom `/x/*` requests to a separate route host. The API starts early so the Gateway can check health while workspace migrations are still running.
- **CLI socket** lets local commands reach the running Assistant over a Unix socket. A command can inspect state or send a message into a conversation.
- **Channels & voice** turn messages and speech into conversation input. They retry failed incoming messages, check webhook health, and recover call state after a restart.
- **[Automation](/docs/developer-guide/internals/scheduling)** decides when work is due. A schedule fires at a chosen time, a watcher reacts to a change, and a heartbeat periodically checks for work. The schedule worker runs scheduled jobs while the daemon polls watchers.

## What happens during a turn?

- **Conversations** own the history and active turn. The Assistant establishes [who is acting](/docs/developer-guide/internals/turn-actor) on each turn, gathers relevant context, and asks a model for a reply or an action.
- **Model providers** connect the Assistant to the configured models. Changing the model for one conversation leaves its history intact.
- **Tools & plugins** make actions available to the model. Skills supply instructions. Plugins and configured Model Context Protocol (MCP) servers can add tools. When an action requires guardian approval, the Assistant waits for a decision and withdraws the request if it expires.
- **Delegated work** has a lifetime of its own. A turn can launch a workflow, ask a subagent to research a topic, or open a session with an external coding agent. Each has its own state and can outlive the tool call that started it.
- **Vault client** asks the [Credential Vault](/docs/architecture/credential-vault) to perform an authenticated operation. For the morning briefing, a calendar tool can pass a credential handle and get back meetings while the vault keeps the access token.

## What keeps the Assistant running?

- **Workspace** holds the Cadet's files and SQLite database. Workspace services prepare prompt files, migrate stored data, watch for configuration changes, record changes in Git, and sync the Cadet’s identity and avatar with the platform.
- **[Memory](/docs/developer-guide/internals/memory)** finds relevant context for a turn. It can rebuild a keyword index from stored messages and use embeddings to find related material.
- **Process supervision** keeps one daemon in charge of the workspace. It monitors disk and resource pressure, watches for a stalled event loop, and reaps orphaned processes when the daemon runs as PID 1 on Linux. For example, low disk space can pause scheduled work until disk space is available.

## What happens on restart?

**During a normal shutdown**, the daemon runs cleanup in reverse startup order. A voice session can save pending results before the conversation store closes. The daemon then signals the workspace monitor to stop, closes SQLite, and releases its PID file last.

**After an interruption**, each service checks the work it owns. A workflow left running can be marked interrupted. If conversation recovery is enabled, the Assistant can start a fresh turn with the saved history and an interruption notice. This gives the model a chance to check whether a tool already completed its action before trying again. Replaying a send operation blindly could deliver the same briefing twice.
