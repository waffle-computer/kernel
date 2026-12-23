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
  "descriptor-races": ["refused", "exec"],
  "old-exec": ["mask", "left", "pending", "actions", "due", "refused", "raised"],
  "old-exit":
    "values handlers pre before after alone peer kill resume default signaled exit-ppoll exit-read exit-sem_wait caught pending canceled worker race".split(
      " ",
    ),
  "interrupted-waits":
    "interrupt restart ignored post nested pending inner busy objects race".split(" "),
  io: ["pipe", "leave", "nonblock", "pipe2", "replace", "offsets", "append"],
  "old-kill": "self sibling main exited zero invalid esrch raise mask wait".split(" "),
  slots: ["joined", "detached", "reaped", "canceled", "pair"],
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
/** The next `pthread_create` then says EAGAIN, and `/proc` still counts it. */
const JOINED_TOO_SOON = {
  new: "a thread that was joined keeps its place until its Worker has left it",
}
const FAILS: Readonly<Record<string, Case["fails"]>> = {
  "libc-sockets": {
    linux: "it checks the sizes of Waffle's own buffers",
    new: "SO_DOMAIN gives nothing when there is room for one byte",
  },
  "libc-udp": {
    linux: "it checks our C library's own numbers for flags",
    new: "SO_BROADCAST can be set, as on Linux",
  },
  "continuation-semaphores": NO_NAMED_SEMAPHORES,
  "named-semaphores api": NO_NAMED_SEMAPHORES,
  "named-semaphores signals": NO_NAMED_SEMAPHORES,
  "named-semaphores cancel": NO_NAMED_SEMAPHORES,
  "named-semaphores processes": NO_NAMED_SEMAPHORES,
  "named-semaphores contend": NO_NAMED_SEMAPHORES,
  "old-exec due": { new: "a call returns before the handler of a signal that waits has run" },
  "old-exec pending": {
    new: "what the only thread sends itself counts as sent to the process, so the next program gets it",
  },
  "slots canceled": JOINED_TOO_SOON,
  "slots reaped": JOINED_TOO_SOON,
}

export default Object.entries(PROGRAMS).flatMap(([program, scenes]) =>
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
