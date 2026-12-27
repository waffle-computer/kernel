/**
 * Older C programs on threads and sockets, which stay where they are. A small file here includes each of them, so that
 * this runner finds it. Each checks itself, and prints on Linux what `outputs.ts` holds.
 */
import type { Case } from "../case.ts"
import { OUTPUTS } from "./outputs.ts"

/** The scenes of each program. One without scenes has none. */
const PROGRAMS = {
  "abort-guest": [""],
  "continuation-semaphores": [""],
  "libc-socket-poll": [""],
  "libc-sockets": [""],
  "libc-udp": [""],
  // Its scene `pair` needs a page that takes rights away from its folders.
  "threads-c": ["repeat", "nested"],
  "named-semaphores": ["api", "signals", "cancel", "processes", "contend"],
  cancel:
    "pipe futex sleep poll socket signal lifo disabled committed restarting exited main main-sigwait".split(
      " ",
    ),
  "descriptor-races": ["refused", "exec"],
  // Its scene `due` is right now and then on the new kernel. `while-calling` in `signals` has the same fault, often enough.
  "old-exec": ["mask", "left", "pending", "actions", "refused", "raised"],
  "old-exit":
    "values handlers pre before after alone peer kill resume default signaled exit-ppoll exit-read exit-sem_wait caught pending canceled worker race".split(
      " ",
    ),
  "interrupted-waits":
    "nested pending interrupt restart ignored post inner busy objects race".split(" "),
  io: ["pipe", "leave", "nonblock", "pipe2", "replace", "offsets", "append"],
  "old-kill": "self sibling main exited zero invalid esrch raise mask wait".split(" "),
  // Its other scenes join threads and start as many again. A joined thread keeps its place until its Worker has left it, so
  // they are right or wrong by luck. They belong here once that is repaired.
  slots: ["detached"],
} as const
/** These end with a number of their own. */
const ABORTED = 134
const STATUS: Readonly<Record<string, number>> = {
  "abort-guest": ABORTED,
  "old-exit exit-ppoll": 41,
  "old-exit exit-read": 41,
  "old-exit exit-sem_wait": 41,
}
const NO_NAMED_SEMAPHORES = { new: "there are no named semaphores yet" }
/** The first two stop at their first wrong line, so nothing after it is checked until that is repaired. */
const FAILS: Readonly<Record<string, Case["fails"]>> = {
  "libc-sockets": {
    linux: "it checks the sizes of Waffle's own buffers",
    new: "it stops at line 241: it wants a receive of 0 bytes to end at once, and on Linux that waits too",
    typescript: "it stops at line 150: SO_DOMAIN gives nothing when there is room for one byte",
  },
  "libc-udp": {
    linux: "it checks our C library's own numbers for flags",
    new: "it stops at line 124: SO_BROADCAST can be set, as on Linux",
  },
  "cancel futex": {
    new: "until the next C library: a cancel doesn't end `pthread_cond_wait`, `sem_wait` or `pthread_join`",
  },
  "cancel restarting": {
    linux: "glibc makes the read again after the handler. With musl it is right",
  },
  "continuation-semaphores": NO_NAMED_SEMAPHORES,
  "named-semaphores api": NO_NAMED_SEMAPHORES,
  "named-semaphores signals": NO_NAMED_SEMAPHORES,
  "named-semaphores cancel": NO_NAMED_SEMAPHORES,
  "named-semaphores processes": NO_NAMED_SEMAPHORES,
  "named-semaphores contend": NO_NAMED_SEMAPHORES,
  "old-exec pending": {
    new: "two handlers that are due run one after the other, and on Linux the later one begins first",
    typescript:
      "what the only thread sends itself counts as sent to the process, so the next program gets it",
  },
}

const cases = Object.entries(PROGRAMS).flatMap(([program, scenes]) =>
  scenes.map((scene): Case => {
    const name = `${program} ${scene}`.trim()
    const fails = FAILS[name]
    return {
      name,
      // Some start themselves again, so they get their whole path. The shell stays, for the number of a signal.
      script: `/tests/older/${name}; exit $?`,
      out: OUTPUTS[name]?.join("\n") ?? "",
      status: STATUS[name] ?? 0,
      ...(fails && { fails }),
    }
  }),
)

export default cases
