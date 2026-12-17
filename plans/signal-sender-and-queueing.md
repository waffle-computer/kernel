# Signal sender and real-time queueing

Two ways a delivered signal still differs from Linux. Both belong to the process-directed delivery
path and need no libc change.

- **Sender of `kill` and `raise`.** Linux fills `si_pid` and `si_uid`; Waffle leaves both at 0. The
  raw siginfo record already has both words, and `sigqueue` and `pthread_kill` fill them. Record
  the sender where the signal becomes pending, and report it through the handler, `sigtimedwait`
  and `signalfd`.
- **Real-time queueing.** Linux queues every instance of a signal from `SIGRTMIN` to `SIGRTMAX` with
  its own `si_value` and delivers them in order, lowest number first. Waffle merges a second
  pending instance into the first. Queue them, and keep merging standard signals.
- **Bound.** Linux limits the queue by `RLIMIT_SIGPENDING`, and `sigqueue` fails with `EAGAIN` when
  it is full. Design the bound together with resource limits.

When each part lands, remove its row from the table in
`packages/waffle/tests/linux-parity-libc.test.ts` and its text from `docs/host-abi.md`, and have the
C and Rust parity fixtures compare it with Linux.
