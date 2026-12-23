# Guest imports over a call core that never blocks

| File | What it holds |
| --- | --- |
| `calls.ts` | `Calls<P>`: what a kernel implements. Plain values in, a number out: a result, a negative errno, `BLOCK` or `GONE` |
| `placement.ts` | How a program waits: `jspiPlacement` suspends the stack, `parkPlacement` stops the Worker. Write another one for another way to wait |
| `imports.ts` | `makeImports(wanted, seat, guest, calls, placement)`: the WASI preview 1, `runtime_proc` and `runtime_fs` imports of a program |
| `exec-request.ts` | What libc passes for `execve` and `posix_spawn`, copied out of the program once, before the call can wait |
| `wire.ts` | Numbers of the guest ABI, guest memory views, pathnames as byte strings |
| `gate.ts` | Small Wasm functions around imports and exports: `gate` calls a plain import first and the suspending one only when needed, `meter` counts calls that never wait, `entrance` is one pair of `promising` functions for all programs |
| `trap.ts` | `LEAVE`, the error an import throws to end a guest |

Use it like this:

```ts
const guest = new Guest()
const seat = { proc, dispatch: undefined, progress: 0, deadline: NO_DEADLINE, request: undefined, first: 0 }
const imports = makeImports(WebAssembly.Module.imports(module), seat, guest, kernel, jspiPlacement(kernel, wait))
const instance = new WebAssembly.Instance(module, imports)
guest.bind(instance.exports.memory)
```

Rules:

- `BLOCK` means "I noted on `proc` what you wait for". The placement waits, then makes the same call again.
- Only these imports can wait: `fd_read`, `fd_write`, `poll_oneoff`, `sched_yield`, `waitid`, `clock_nanosleep`, `sigsuspend`, `exec`, `kill`, `kill_group`, `signal`, `signal_mask` and the loop check `__waffle_fatal`. They are also where handlers run. All others are plain function calls.
- `seat.proc` is read on every call. A kernel may point it at another process between two calls, which is how a forked child borrows its parent's instance.
- After `BLOCK`, `seat.progress` holds the bytes a write has moved, `seat.deadline` the end of a timed wait, and `seat.request` what `exec` or `spawn` will start.
- Call `clearSeat(seat)` when a program has left. A program killed in the middle of a write leaves its progress behind.
- A guest export that the host calls directly (`__wafflify_rewind`, the signal thunk) can reach the loop check. Engines refuse to suspend there, and refuse even the call of a suspending import. So the loop check is marked `fromHost` and always gets the gate, and `tick` must answer 0 while the host makes such a call.
- With `meteredCalls` set, the program gives way after that many calls that never wait. Without it, a loop of such calls runs until its next loop check, 4,096 turns later.
- Start programs through `jspiEntrance()`. Making a function `promising` costs about 0.2 ms in Firefox, and this does it once for all programs.
- Exit, a kill and a successful `exec` all leave the guest by throwing `LEAVE`. The kernel has already done the work by then.

Seals, `prlimit` on another process, and `waitid` usage counters are stubs.
