/** Why some of the C programs fail. The list only gets shorter: a run fails when one of these passes. */
import { Engine, Kernel } from "../runner/names.ts"
import type { Plan } from "../runner/plan.ts"

type Reasons = Readonly<Record<string, string>>
const NAMED = "named semaphores are not there yet"
const MEMFD = "`memfd_create` is not there yet"
/** The program fails on a real Linux too, because it was written for a system that can do less. */
const LESS = "the test wants an error where Linux has none: "

const BOTH: Reasons = {
  "libc/access":
    "the test wants a file for writing only to be readable, and `faccessat` to refuse it",
  "libc/fadvise": `${LESS}\`posix_fadvise\` on a folder`,
  "libc/fallocate": `${LESS}\`posix_fallocate\``,
  "libc/fcntl": `${LESS}\`F_SETLK\``,
  "libc/open_relative_path": `${LESS}a name that is not UTF-8`,
  "libc/pselect": `${LESS}\`pselect\` with only \`errorfds\``,
  "libc/timezone": "the test wants another `tzname` for UTC",
  "linux/libc-fork-s2q": "a fork in a function that a fork came back to",
  "linux/libc-posix-wiring": `${LESS}\`socket\``,
}
/** All that open a semaphore by its name. */
const SEMAPHORES = `
  close-1-1 close-2-1 close-3-1 close-3-2 getvalue-1-1 getvalue-2-1 getvalue-4-1 getvalue-5-1 open-1-1 open-1-3 open-1-4
  open-10-1 open-15-1 open-2-1 open-2-2 open-3-1 open-4-1 post-1-1 post-1-2 post-2-1 post-4-1 post-5-1 post-6-1
  unlink-1-1 unlink-2-1 unlink-6-1 unlink-7-1 unlink-9-1 wait-1-1 wait-1-2 wait-11-1 wait-12-1 wait-3-1 wait-5-1`
  .trim()
  .split(/\s+/)
const KNOWN: Readonly<Record<Kernel, Reasons>> = {
  [Kernel.Today]: {
    ...BOTH,
    "libc/ftruncate": "a file that nobody may read opens for reading only as root",
    "libc/poll-badfd": "`poll` counts only the bad descriptor and not the ready one",
    "linux/libc-fork-start-command": "`kill(-1)` has another error in a child",
    "linux/libc-process": "the test wants the number of processors that `bun run test` sets for it",
    "linux/procfs-fd-stat": "`/proc/PID/fd` has another size than entries",
  },
  [Kernel.New]: {
    ...BOTH,
    ...Object.fromEntries(SEMAPHORES.map((name) => [`posix/posix-sem-${name}`, NAMED])),
    "libc/stdio_nonblocking": `${LESS}\`O_APPEND\` on the input`,
    "linux/libc-clock-parity":
      "`/proc/uptime` begins with the system, and the clock for it with the page",
    "linux/libc-fork-start-command":
      "the test reads what today's kernel alone says about a failed `execve`",
    "linux/libc-linux-events": MEMFD,
    "linux/libc-memfd-seals": MEMFD,
    "linux/libc-mmap-shared": "shared memory of files is not there yet",
    "linux/libc-opath-parity": "`ioctl` on a path-only descriptor says ENOTTY instead of EBADF",
    "linux/libc-pipe-fstat": "a FIFO as the input ends before its bytes came",
    "linux/libc-proc-threads": "threads have no names of their own in `/proc`",
    "linux/libc-process": "a descriptor of `F_DUPFD_CLOEXEC` stays open after `exec`",
    "linux/libc-pty-parity": "`ttyname` finds no name",
    "linux/libc-resource-limits": "a limit for a negative process has another error",
    "linux/libc-signals-parity": "`sigqueue` is not there yet",
    "linux/libc-socket-poll": "the test calls an import that only today's kernel has",
    "linux/libc-statfs-parity": "`statfs` knows no `/proc` and no `/dev/pts`",
    "linux/pipe-short-reads":
      "the test wants 64 KiB of a pipe for each process, as today's kernel has them",
    "linux/s3-timers-sleep": "timers of processes are not there yet",
    "linux/thread-kill-signals": "a signal from `pthread_kill` does not say so",
    "linux/tty-edge-events": "a terminal is ready where Linux waits for another event",
  },
}
/** In Bun the files are only in memory, and there is less of it. */
const IN_BUN: Reasons = {
  "libc/write": "writes 100 MiB, which is more than there is room for, for ever",
}

export function knownFor({ engine, kernel }: Plan, name: string): string | undefined {
  const known = KNOWN[kernel][name]
  return known ?? (engine === Engine.Bun && kernel === Kernel.New ? IN_BUN[name] : undefined)
}

/** Right only most of the time, so they are not run there. */
const UNSTEADY_IN_BUN: Reasons = {
  "linux/libc-proc":
    "the idle time in `/proc/uptime` can go back, because a program's time is counted when its turn ends",
}
export const unsteadyFor = ({ engine, kernel }: Plan, name: string): string | undefined =>
  engine === Engine.Bun && kernel === Kernel.New ? UNSTEADY_IN_BUN[name] : undefined
