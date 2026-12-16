---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

Name every lease a browser or device provider could not release, and every warmed session mobile could not close (a refused close only when `DeviceProvider.release()` failed too), in the `provision` error when preparation fails part-way. Releasing what a run prepared now stops waiting once its cleanup budget ends, and the error names each lease still pending.
