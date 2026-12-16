---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the replay cache confirming an `agent.act()` recording before the action finishes.
In standalone `launch()` contexts, a caught action failure now drops only completed, unconfirmed actions, even after a provider outage. Later checks can still confirm actions that were running when the failure occurred.
