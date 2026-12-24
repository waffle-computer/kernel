---
"@waffle-os/runtime": patch
---

A program that can't work is refused with `ENOEXEC` when it starts, and whoever starts it hears of that: one that imports what nobody has or imports it with another type, and one without a `_start` that takes and returns nothing. Before, it began, and ended with an error later.

The first line of a script is read as Linux reads it. Only the first 256 bytes count, a path that could go on behind them isn't used, and a zero byte ends the path and the argument.
