The Cadet body is composed of three separate, yet important subsystems:

- [Gateway](/docs/architecture/gateway) - Manages all incoming requests to the Cadet. It is the boundary that says what can or cannot speak to the Assistant.
- [Assistant](/docs/architecture/assistant) - The core model loop and workspace. This is where the Assistant spends the majority of its work.
- [Credential Vault](/docs/architecture/credential-vault) - Where all the secrets the Cadet needs to authenticate themselves to external systems.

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

  click Gateway href "/docs/architecture/gateway" _self
  click Assistant href "/docs/architecture/assistant" _self
  click CES href "/docs/architecture/credential-vault" _self
```

[← Back to the Cadet ecosystem](/docs/architecture)
