---
name: gym
description: Use when the Guardian corrects a recurring mistake, states a preference for future tasks, or explicitly asks you to learn from a correction.
metadata:
  emoji: "🏋️"
  cadet:
    category: productivity
---

# Propose a lesson

Fix the immediate mistake without waiting for a lesson decision. If the Guardian
only asks for a one-time change, such as “Make today's lunch an hour,” stop there.

When the Guardian says “From now on, give lunch an hour unless I say otherwise,”
use the Bash tool to propose the correction for review.

```sh
gym lessons propose --feedback 'Default lunch to 60 minutes unless I specify a duration.'
```

Use the Guardian's wording and preserve exceptions. Pass the feedback as one
safely quoted argument. Leave out unrelated conversation details. If the scope
is unclear, ask whether the change should apply in future.

The command returns a request ID. The Guardian can edit, save or dismiss the
proposal. Leave that choice to them. Never run the acceptance callback yourself.
A proposal does not mean a lesson was saved or that model weights changed.
