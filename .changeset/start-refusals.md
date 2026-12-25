---
"@waffle-os/runtime": patch
---

A program that can't work is refused with `ENOEXEC` when it starts, and whoever starts it hears of that: one that imports what nobody has or imports it with another type, and one without a `_start` that takes and returns nothing. Before, it began, and ended with an error later.

The first line of a script is read as Linux reads it. Only the first 256 bytes count, a path that could go on behind them isn't used, and a zero byte ends the path and the argument. A carriage return ends neither of them. So a script with line ends from Windows asks for an interpreter whose name ends with one, and fails with `ENOENT`, as on Linux.

A program that the page replaces while another Worker starts it can be started again afterwards. That Worker could refuse the new one until the page was loaded again.

A large program that was killed just before its check began no longer keeps that check busy, and other large programs don't wait for it.
