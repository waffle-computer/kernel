---
"@waffle-os/runtime": patch
---

Isolate code-split browser Worker entrypoints (`fs-worker`, `process-owner-worker`, `display/service-worker`) behind thin dynamic-import bootstrappers so split-chunk Vite builds (`singleFileWorkers: false`) never emit exports from Worker entries or back-import a Worker entry URL from dynamic chunks, fixing worker re-evaluation on iOS Safari (WebKit Bug 324459).
