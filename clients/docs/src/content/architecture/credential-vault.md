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

The arrows use the same colors as the [Cadet diagram](/docs/architecture/cadet). Red edges are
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

  click Assistant href "/docs/architecture/assistant" _self
```

[← Back to the Cadet diagram](/docs/architecture/cadet)
