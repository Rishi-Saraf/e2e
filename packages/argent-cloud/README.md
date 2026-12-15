# @e2e-dev/argent-cloud

Run `@e2e-dev/mobile` tests on [Argent Cloud](https://argent.swmansion.com) iOS simulators.
Each worker gets its own cloud machine and simulator, its build installed, and automatic cleanup.

```ts
import { mobile } from '@e2e-dev/mobile';
import { argent } from '@e2e-dev/argent-cloud';

const engine = mobile({ platform: 'ios', device: argent() });
```

Set `ARGENT_CLOUD_API_KEY` in the run environment. The provider drives Argent Cloud through
[`argent-cloud`](https://www.npmjs.com/package/argent-cloud), a dependency pinned to the version
it is tested with; set `ARGENT_CLOUD_BIN` to use another `argent-cloud` instead. The provider
runs on Apple silicon Macs and on Linux (x86_64 or arm64, glibc 2.35 or later) and needs no Xcode.

This package is Apache-2.0, but `argent-cloud`, which it installs, is proprietary software of
Software Mansion, licensed only for use with Argent and Argent Cloud.

See the [integration guide](https://e2e.com/docs/integrations/argent) for setup and options.

## How it works

Each worker logs in its own `argent-cloud` session, acquires a machine, and starts a
local agent-device daemon whose `xcrun`, `xcodebuild` and `plutil` are shims that run
simulator commands on that machine, the way Argent Cloud runs Maestro and Appium. The
daemon runs agent-device's prebuilt iOS runner from its GitHub release, checked against
the sha256 pinned in `src/provider.ts` for that agent-device version. Off macOS, a preload (`shims/agent-device-host.cjs`) tells
agent-device it runs on a Mac.
