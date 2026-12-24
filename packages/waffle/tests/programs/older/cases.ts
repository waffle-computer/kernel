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
  // Its scene `due` is right now and then on the new kernel. `while-calling` in `signals` has the same fault, often enough.
  "old-exec": ["mask", "left", "pending", "actions", "refused", "raised"],
  "old-exit":
    "values handlers pre before after alone peer kill resume default signaled exit-ppoll exit-read exit-sem_wait caught pending canceled worker race".split(
      " ",
    ),
  // Its scenes `nested` and `pending` hang now and then on the new kernel: a handler that calls `raise` can wait for the
  // thread that sent its signal, and isn't woken. They belong here once the case in `threads` for that is right.
  "interrupted-waits": "interrupt restart ignored post inner busy objects race".split(" "),
  io: ["pipe", "leave", "nonblock", "pipe2", "replace", "offsets", "append"],
  "old-kill": "self sibling main exited zero invalid esrch raise mask wait".split(" "),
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
    new: "it stops at line 150: SO_DOMAIN gives nothing when there is room for one byte",
  },
  "libc-udp": {
    linux: "it checks our C library's own numbers for flags",
    new: "it stops at line 124: SO_BROADCAST can be set, as on Linux",
  },
  "continuation-semaphores": NO_NAMED_SEMAPHORES,
  "named-semaphores api": NO_NAMED_SEMAPHORES,
  "named-semaphores signals": NO_NAMED_SEMAPHORES,
  "named-semaphores cancel": NO_NAMED_SEMAPHORES,
  "named-semaphores processes": NO_NAMED_SEMAPHORES,
  "named-semaphores contend": NO_NAMED_SEMAPHORES,
  "old-exec pending": {
    new: "what the only thread sends itself counts as sent to the process, so the next program gets it",
  },
}

/** Each is right now and then although threads keep their places too long, and all of them eight times are not. */
const SLOTS = ["joined", "reaped", "canceled", "pair"]
const slots: Case = {
  name: "slots: threads that were joined always leave room for as many again",
  script: `for time in 1 2 3 4 5 6 7 8; do for scene in ${SLOTS.join(" ")}; do /tests/older/slots $scene || echo "$scene ends with $?"; done; done | sort -u`,
  out: SLOTS.flatMap((scene) => (OUTPUTS[`slots ${scene}`] ?? []).filter(Boolean))
    .toSorted()
    .filter((line, at, all) => line !== all[at - 1])
    .map((line) => `${line}\n`)
    .join(""),
  fails: { new: "a thread that was joined keeps its place until its Worker has left it" },
}

const single = Object.entries(PROGRAMS).flatMap(([program, scenes]) =>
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

export default single.concat(slots)
