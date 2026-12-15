#!/bin/sh
# Runs every desktop testbed suite whole, each into its own report: the AppKit
# sign-in form into .e2e, TaskBoard into .e2e/swiftui, FocusTimer into
# .e2e/menubar. Each runs even when one before it fails. A filter or a flag
# selects within one suite, so this script takes none: pass them to
# `pnpm test` (AppKit), `pnpm test:swiftui` (TaskBoard), or
# `pnpm test:menubar` (FocusTimer).
set -u
if [ "$#" -gt 0 ]; then
  echo "test:all takes no arguments: pass them to 'pnpm test' (AppKit), 'pnpm test:swiftui' (TaskBoard), or 'pnpm test:menubar' (FocusTimer)" >&2
  exit 2
fi
pnpm run test
appkit=$?
pnpm run test:swiftui
swiftui=$?
pnpm run test:menubar
menubar=$?
[ "$appkit" -eq 0 ] && [ "$swiftui" -eq 0 ] && [ "$menubar" -eq 0 ]
