# Process and file call lab

Prototypes only. Nothing here ships, and nothing here is pushed.

Two targets, tested in Chromium, Firefox and WebKit:

1. Starting a small command, from the shell's request to its collected exit status, takes under 1 ms, with no new Worker and none of our code loaded again.
2. An ordinary file call (stat, open, small read or write, readdir, close) normally does not leave the program's own Worker, with the durability and crash guarantees of today's kernel.

## The one shared rule

A system call never blocks. It answers with an errno, or it says that it would block and names what it waits for. Whoever placed the program decides how to wait: suspend the stack (JSPI), unwind it (Wafflify), park the Worker (`Atomics.wait`), or run something else first. That keeps one guest ABI usable by every design here.

## Who writes what

| Directory | Branch | Contents |
| --- | --- | --- |
| `lab/abi/` | `redesign/home` | Guest imports (WASI preview 1, `runtime_proc`, `runtime_fs`) over a non-blocking system call core. Other branches merge it and send fixes back, they do not fork it |
| `lab/home/` | `redesign/home` | Kernel and small programs in one Worker |
| `lab/pool/` | `redesign/pool` | One warm Worker per process, kernel tables in shared memory |
| `lab/files/` | `redesign/files` | File state: shared-memory reads, batched writes, OPFS log |
| `lab/suspend/` | `redesign/suspend` | Pausing and moving programs without JSPI |
| `lab/limits/` | `redesign/limits` | What each engine can do at best |
