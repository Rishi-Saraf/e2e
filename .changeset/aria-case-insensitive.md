---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`.
