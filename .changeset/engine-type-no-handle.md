---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Remove the `EngineHandle` type and make `defineEngine` return the engine you pass it unchanged.

Config loading, `launch()`, and the MCP server now check an engine's `name`, `version`, `platform`, and functions, so a target can take any `Engine` object. `defineEngine` still infers its types and rejects worker data that does not survive JSON at compile time, but no longer checks, copies, or freezes the engine at run time, and no longer rejects unknown keys.

#### Migration

```diff
- import { defineEngine, type EngineHandle } from 'e2e/engine';
- export interface KioskEngine extends EngineHandle<undefined, 'kiosk'> {}
+ import { defineEngine, type Engine } from 'e2e/engine';
+ export interface KioskEngine extends Engine<undefined, 'kiosk'> {}
```
