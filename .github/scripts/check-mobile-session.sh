#!/usr/bin/env bash
# The deterministic suite has already installed the app on this worker.
set -euo pipefail

if [[ "$1" == ios-simulator ]]; then
  export E2E_MOBILE_BENCHMARK_IOS_DEVICE="${E2E_MOBILE_BENCHMARK_IOS_DEVICE%%,*}"
fi

mobile_session() {
  node node_modules/e2e/dist/cli/bin.js session -s benchmark "$@"
}

mobile_session open --target "$1"
trap 'mobile_session close' EXIT
mobile_session run-code 'await app.close(); await app.open()'
mobile_session run-code 'await expect(screen.getByTestId("Login Form")).toBeVisible()'
mobile_session snapshot | grep -F 'Login Form'
mobile_session lines | grep -F 'await app.close()'
trap - EXIT
mobile_session close
