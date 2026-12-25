The Assistant runs conversations, calls models, and executes tools. It is made up of the following components.

- HTTP API - Receives HTTP requests and WebSocket connections from the Gateway.
- `assistant` CLI - The command-line interface included in the Assistant package. Commands that need the running Assistant connect through the CLI socket.
- CLI Socket - A Unix socket that accepts commands from local processes.
- Channels & Voice - Deliver messages and speech to conversations, retry failed messages, and manage live calls.
- Resource Checks - Track disk space, memory pressure, and event loop responsiveness. The Scheduler checks disk pressure before starting background work.
- Scheduler - Runs scheduled jobs and polls watchers for changes that can start a turn.
- Conversations - Maintain message history, assemble context for each turn, and coordinate model calls and tool execution.
- Model Providers - Connect conversations to the configured language models.
- Tools & Plugins - Supply actions the model can request and check whether each action needs guardian approval.
- Workflows & Subagents - Workflows run a defined sequence of steps. Subagents run their own conversations and report results to the parent conversation.
- Memory - Searches stored messages and workspace content for context relevant to the current turn.
- Workspace - Holds the Assistant’s files, configuration, and SQLite database.
- Vault Client - Sends credential handles and operation requests to the Credential Vault and returns the results to tools.

```mermaid
%%{init: {"themeCSS": ".cluster-label text { fill: #14532d !important; }", "htmlLabels": false, "flowchart": {"htmlLabels": false, "nodeSpacing": 16, "rankSpacing": 32, "padding": 10}}}%%
flowchart TB
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  classDef vault fill:#fef9c3,stroke:#facc15,color:#713f12
  classDef store fill:#f5f5f4,stroke:#a8a29e,color:#44403c

  Gateway["Gateway"]:::gateway

  subgraph assistantBox["Assistant"]
    style assistantBox fill:#dcfce7,stroke:#4ade80,color:#14532d
    HTTP["HTTP API"]
    CLI["assistant CLI"]
    IPC["CLI Socket"]
    Channels["Channels & Voice"]
    Checks["Resource Checks"]
    Scheduler["Scheduler"]
    Turns["Conversations"]
    Models["Model Providers"]
    Tools["Tools & Plugins"]
    Runs["Workflows & Subagents"]
    Memory["Memory"]
    Workspace[("Workspace")]:::store
    Client["Vault Client"]
  end

  Vault["Credential Vault"]:::vault
  Gateway -.-> HTTP
  CLI -.-> IPC
  HTTP -.-> Channels
  HTTP -.-> Turns
  Channels -.-> Turns
  IPC -.-> Turns
  Checks -.-> Scheduler
  Scheduler -.-> Turns
  Turns -.-> Models
  Turns -.-> Tools
  Turns -.-> Workspace
  Turns -.-> Memory
  Memory -.-> Workspace
  Tools -.-> Runs
  Tools -.-> Client
  Client -.-> Vault
  linkStyle 0,1,2,8 stroke:#f97316
  linkStyle 3,4,5,7,9,10,13 stroke:#ef4444
  linkStyle 6,11,12 stroke:#3b82f6
  linkStyle 14,15 stroke:#a855f7

  classDef linked text-decoration:underline
  class Gateway,Vault linked
  click Gateway href "/docs/architecture/gateway" _self
  click Vault href "/docs/architecture/credential-vault" _self
```
