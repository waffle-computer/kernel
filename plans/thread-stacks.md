# Secondary thread stacks

A new pthread's default stack is the module's main stack size, capped at 8 MiB, and libc takes it
from the heap with no guard (`DEFAULT_GUARD_SIZE` is 0). A secondary thread that overflows its
stack overwrites heap memory silently, where the main thread's stack-first layout traps.

- Detect overflow on secondaries: an LLVM stack-limit check against a per-thread `__stack_low`, or
  a canary the thread checks at its exit and at signal delivery points. Compare the code-size and
  call cost of each on a threaded benchmark before choosing.
- Choose a default thread stack size that does not follow the main stack, as Linux's default comes
  from `RLIMIT_STACK`, not from the main thread.
- The memory ledger is unaffected: stacks live in guest linear memory, which is charged once at
  its declared maximum.
