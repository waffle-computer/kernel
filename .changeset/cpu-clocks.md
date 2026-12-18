---
"@waffle-os/runtime": patch
---

Programs can read the CPU time they use. `clock_time_get` and `clock_res_get` accept clocks 2 (the process) and 3 (the calling thread), which count time spent running and not time spent waiting. `waitid` takes a new `WUSAGE` option (`0x02000000`) that adds the child's CPU time to a 32-byte result, and the new import `runtime_proc.children_cpu_time` reports the time of every child the process waited for. `/proc/<pid>/stat` shows a busy loop's time while it runs, not only after its first wait.
