---
"@waffle-os/runtime": patch
---

The last output of a booted system no longer gets lost. When PID 1 exits or crashes, or the system is rebooted or stopped, everything the programs wrote to the console and to terminals from `openTerminal()` reaches the host, followed by the end of the stream, also when the host starts to read later. Before, the stop dropped up to 64 KiB of unread output. The stop still never waits for the host to read.
