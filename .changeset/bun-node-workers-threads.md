---
"@waffle-os/runtime": patch
---

Under Bun, `nodeWorkers()` starts Bun's own Workers. A guest that started a second thread now settles its exit status there; before, its result never settled because the runtime waited for a Worker exit event that `node:worker_threads` threads do not dispatch under Bun.
