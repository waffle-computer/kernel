---
"@waffle-os/runtime": patch
---

A guest no longer misses network news that arrives while it handles earlier news. The watcher compared the network ring only with its state after the callback, so a record written in between woke nobody. Under steady traffic the ring could then fill up, and both sides waited until the guest made another network call. The network and file change watchers also give their thread a task turn when changes keep coming, so timers and messages no longer wait for the traffic to pause.
