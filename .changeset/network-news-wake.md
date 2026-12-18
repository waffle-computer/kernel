---
"@waffle-os/runtime": patch
---

A guest no longer misses network news that arrives while it handles earlier news. The watcher compared the network ring only with its state after the callback, so a record written in between woke nobody. Under steady traffic the ring could then fill up, and both sides waited until the guest made another network call. The network and file change watchers also give their thread a task turn when changes keep coming, so its other tasks no longer wait for the traffic to pause. `NetHost.onNews` also reports news that came before it was registered, and calling it again replaces the callback without a second wake for each record.
