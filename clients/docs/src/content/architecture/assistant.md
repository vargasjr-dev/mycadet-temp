The Assistant runs conversations, calls models, and executes tools. It is made up of the following components.

- [Runtime Server](/docs/architecture/assistant/runtime) - Receives HTTP requests and WebSocket connections from the Gateway.
- `assistant` CLI - The command-line interface included in the Assistant package. An Operator with access to the container can run commands directly for debugging. Shell tools can also invoke the CLI.
- CLI Socket - A Unix socket that accepts commands for the running Assistant and dispatches them to the corresponding handlers.
- Channels & Voice - Deliver messages and speech to conversations, retry failed messages, and manage live calls.
- Monitoring - A worker process that samples resource usage and periodically commits workspace changes to Git.
- Scheduler - A separate worker process that claims and runs scheduled jobs. The main Assistant process polls watchers independently.
- Conversations - Maintain message history, assemble context for each turn, and coordinate model calls and tool execution.
- Model Providers - Connect conversations to the configured language models.
- Tools - Execute actions requested by the model after checking permissions and any required guardian approvals.
- Workflows - Run a defined sequence of steps and track each run's progress.
- Subagents - Run their own conversations and report results to the parent conversation.
- Memory - Searches stored messages and workspace content for context relevant to the current turn.
- Workspace - Holds the Assistant’s files, configuration, and SQLite database.
- Vault Client - Connects to the Credential Vault. `assistant credentials list` opens its own client session. Other `assistant credentials` commands go through the CLI socket, where handlers can use the running Assistant's vault client.

```mermaid
%%{init: {"themeCSS": ".cluster-label text { fill: #14532d !important; } .edgeLabel text { fill: #18181b !important; } .edgeLabel rect { fill: #f4f4f5 !important; opacity: 1 !important; }", "htmlLabels": false, "flowchart": {"htmlLabels": false, "nodeSpacing": 16, "rankSpacing": 32, "padding": 10}}}%%
flowchart TB
  classDef gateway fill:#dbeafe,stroke:#60a5fa,color:#1e3a8a
  classDef operator fill:#dcfce7,stroke:#4ade80,color:#14532d
  classDef vault fill:#fef9c3,stroke:#facc15,color:#713f12
  classDef store fill:#f5f5f4,stroke:#a8a29e,color:#44403c

  Operator["Operator"]:::operator
  Gateway["Gateway"]:::gateway

  subgraph assistantBox["Assistant"]
    style assistantBox fill:#dcfce7,stroke:#4ade80,color:#14532d
    CLI["assistant CLI"]
    IPC["CLI Socket"]
    HTTP["Runtime Server"]
    Channels["Channels & Voice"]
    Monitoring["Monitoring"]
    Scheduler["Scheduler"]
    Turns["Conversations"]
    Models["Model Providers"]
    Tools["Tools"]
    Workflows["Workflows"]
    Subagents["Subagents"]
    Memory["Memory"]
    Workspace[("Workspace")]:::store
    Client["Vault Client"]
  end

  Vault["Credential Vault"]:::vault
  Operator -.->|exec| CLI
  Gateway -.->|HTTP| HTTP
  CLI -.-> IPC
  HTTP -.-> Channels
  HTTP -.-> Turns
  Channels -.-> Turns
  IPC -.-> Turns
  Scheduler -.-> Turns
  Turns -.-> Models
  Turns -.-> Tools
  Turns -.-> Workspace
  Turns -.-> Memory
  Memory -.-> Workspace
  Monitoring -.-> Workspace
  Tools -.-> Workflows
  Tools -.-> Subagents
  Tools -.-> CLI
  Tools -.-> Client
  CLI -.->|list| Client
  IPC -.-> Client
  Client -.-> Vault
  linkStyle 0,1,2,3,8 stroke:#f97316
  linkStyle 4,5,6,7,9,10,13,14,15,16 stroke:#ef4444
  linkStyle 11,12 stroke:#3b82f6
  linkStyle 17,18,19,20 stroke:#a855f7

  classDef linked text-decoration:underline
  class Gateway,Vault,HTTP linked
  click HTTP href "/docs/architecture/assistant/runtime" _self
  click Gateway href "/docs/architecture/gateway" _self
  click Vault href "/docs/architecture/credential-vault" _self
```
