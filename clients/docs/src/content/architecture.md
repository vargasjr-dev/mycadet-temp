Cadet is a digital assistant optimized for being hostable anywhere and accessible from anywhere. This page breaks down how it all works from the top down.

## The Cadet Ecosystem

There are three core components in the Cadet Ecosystem:

- Clients & Channels - the avenues by which you can interact with a Cadet
- The Operator - the system that manages multiple Cadets through operations like hatching and retiring. Cadet Cloud is an example of an Operator.
- The [Cadet](/docs/architecture/cadet) itself - the assistant that can be run anywhere, all the time, serving their guardians.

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

  click Cadet1 href "/docs/architecture/cadet" _self
  click Cadet2 href "/docs/architecture/cadet" _self
  click Cadet3 href "/docs/architecture/cadet" _self
```
