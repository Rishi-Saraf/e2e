---
'@e2e-dev/electron': patch
---

Add the `hidden` option to `electron()` to keep app windows hidden and keep the app out of the macOS Dock so runs never bring the app to the front or take focus.

```ts
import { electron } from '@e2e-dev/electron';

export const target = {
  name: 'electron',
  engine: electron({ hidden: true }),
  app: { appPath: '.' },
};
```

`hidden` defaults to `false`, so nothing changes unless you set it. Tests read and drive hidden windows the same way as shown ones, and `--headed` turns hiding off so windows appear whenever the app shows them. Native UI that the app opens itself still shows, such as `dialog.showMessageBox()`, file choosers, `dialog.showErrorBox()`, context menus, tray icons, and notifications.

`hidden: true` needs Electron 30 or newer, and older versions fail to launch with `ENGINE_FAILURE`. A packaged app with the `EnableNodeCliInspectArguments` fuse off cannot use `hidden: true` and fails to launch with `UNSUPPORTED_CAPABILITY`.

See [`hidden`](https://e2e.com/docs/reference/electron#hidden).
