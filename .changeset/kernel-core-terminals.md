---
"@waffle-os/runtime": patch
---

Terminals behave more like those of Linux:

- Ctrl-C reaches a program also when nobody reads its output. The signal used to wait until there was room for `^C`. Now the unread output is thrown away.
- A program that is computing while its terminal closes ends with `SIGHUP` at its next call. That call used to fail with an error first.
- When several programs or threads read from one terminal, whoever has waited longest gets the next line.
- A call that a stop from the terminal has interrupted runs the program's handler for `SIGCONT` before it goes on.
- A long paste goes on as soon as a program has made room for it.

The kernel's core in Rust now also has terminals. Pages still run the core in TypeScript.
