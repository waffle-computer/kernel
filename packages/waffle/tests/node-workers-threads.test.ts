import { expect, test } from "bun:test"
import { nodeWorkers } from "../adapter/node-workers.js"
import { createRuntime } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { call, guestModule, i32, notify, store, wait32 } from "./threads-guest-module.js"

const EXIT_CODE = 7
/** The word the second thread sets before it wakes the main thread. */
const JOINED = 64
const THREAD_SPAWN = 0
const PROC_EXIT = 1
const DROP = 0x1a

/** Main spawns a thread, waits until that thread ran, then exits with `EXIT_CODE`. */
const guest = guestModule({
  imports: [
    { module: "wasi", name: "thread-spawn", params: [0x7f] },
    { name: "proc_exit", params: [0x7f], result: false },
  ],
  initial: i32(0).concat(
    call(THREAD_SPAWN),
    [DROP],
    wait32(JOINED),
    i32(EXIT_CODE),
    call(PROC_EXIT),
  ),
  secondary: store(JOINED, i32(1)).concat(notify(JOINED)),
})

test(
  "nodeWorkers settles a guest that exits after its second thread ran",
  async () => {
    const workers = nodeWorkers()
    const runtime = createRuntime({ workers })
    try {
      await installPrograms(runtime, [
        defineProgramPackage({
          name: "threaded",
          programs: [{ path: "/bin/threaded", source: async () => guest }],
        }),
      ])
      const { exit } = await runtime.spawn("/bin/threaded", []).result
      expect(exit).toEqual({ kind: "exited", code: EXIT_CODE, status: EXIT_CODE })
    } finally {
      await runtime.dispose()
      await workers.exited()
    }
    expect(workers.running).toBe(0)
  },
  SUBPROCESS_TEST_MS,
)
