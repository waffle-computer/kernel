// An `exec` that a signal withdraws while the page already refuses it for another reason.
import { afterEach, expect, test } from "bun:test"
import { IMAGE_PRELOAD } from "../browser/worker/preload.js"
import { EBADF } from "../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { execCompletionCancelled } from "../proc/exec.js"
import { ProcOperation } from "../proc/owner/proc-operation.js"
import { Signal } from "../proc/types.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import {
  NEVER,
  READY,
  SIGINFO,
  awaitWord,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)
const program = new ThreadedProgram()
afterEach(() => program.dispose())

const TARGET = "/bin/target"
/** The negated errno of the `exec`, once it has returned. */
const RESULT = 96
const REQUEST = 1024
const request = JSON.stringify({
  executable: TARGET,
  argv: [TARGET],
  env: {},
  cwd: "/",
  fds: [{ parent: 0, child: 0 }],
})
const signal = Signal.SIGUSR1

/** Main calls `exec` with its stdin. Its sibling closes that descriptor and then signals the process. */
const caller = threaded(
  `(drop (call $signal (i32.const ${signal}) (i32.const ${RuntimeSignalMode.HANDLE})))
   ${spawnThread()}
   (i32.atomic.store (i32.const ${RESULT})
     (i32.sub (i32.const 0) (call $exec (i32.const ${REQUEST}) (i32.const ${request.length}))))
   ${awaitWord(NEVER)}`,
  `${awaitWord(READY)} (drop (call $fd_close (i32.const 0)))
   (drop (call $kill (call $pid) (i32.const ${signal})))`,
  `(import "runtime_proc" "getpid" (func $pid (result i32)))
   (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))`,
  `(data (i32.const ${REQUEST}) "${request.replaceAll('"', '\\"')}")
   (func (export "__waffle_signal_dispatch") (result i32)
     (drop (call $claim_signal (i32.const ${SIGINFO}))) (i32.const ${DispatchFlags.RAN}))`,
)
const target = compileWat(
  "target",
  `(module (memory (export "memory") 1) (func (export "_start")))`,
)

/** Blocks this thread, which is the page, so it handles no message meanwhile. */
function blockUntil(ready: () => boolean, what: string): void {
  const deadline = performance.now() + TEST_CAP_MS / 2
  while (!ready()) if (performance.now() > deadline) throw new Error(`never happened: ${what}`)
}

// Include debt until the private Worker's exit is proven. The threaded caller has a shared backing.
function privateCharges(): number {
  return program.runtime.sharedMemory
    .snapshot()
    .holders.filter(
      ({ label, scope, declaredBytes }) =>
        label === "guest-memory" && scope === "worker" && declaredBytes > 0,
    ).length
}

test(
  "an exec that fails for another reason than its signal stops the Worker it started",
  async () => {
    const images = new ThreadImageWorkers()
    let completion: SharedArrayBuffer | undefined
    let preloads = 0
    let chargesAtPreload = 0
    const refused = Promise.withResolvers<void>()
    images.hold = (data) => {
      const message = data as { operation?: unknown; completion?: SharedArrayBuffer } | undefined
      if (message?.operation === ProcOperation.EXEC) completion = message.completion
      // The page learns of the closed descriptor first, and of the signal only after that.
      return message?.operation === ProcOperation.EXEC_WITHDRAW ? refused.promise : undefined
    }
    images.intercept = (message, send) => {
      send()
      if ((message as { type?: unknown } | undefined)?.type !== IMAGE_PRELOAD) return
      preloads++
      chargesAtPreload = privateCharges()
      images.signal(READY)
      blockUntil(() => execCompletionCancelled(completion!), "the caller withdrawing its exec")
    }
    images.install()
    const command = await program.start(await caller, undefined, [
      { path: TARGET, source: () => target },
    ])
    await eventually(() => (images.memories.size ? images.word(RESULT) : undefined), EBADF)
    refused.resolve()
    expect(preloads).toBe(1)
    expect(chargesAtPreload).toBe(1)
    await eventually(privateCharges, 0)
    const callers = program.backings()
    expect(callers).toHaveLength(1)
    expect(callers[0]?.phase).toBe("live")
    expect(callers[0]?.chargedBytes).toBeGreaterThan(0)
    await command.signal(Signal.SIGKILL)
    await program.settled(command)
  },
  TEST_CAP_MS,
)
