import { afterEach, expect, test } from "bun:test"
import { GuestExit } from "../core/control/guest-exit.js"
import { Wasi, WasiExit } from "../core/index.js"
import type { WasiOptions } from "../core/wasi/constants.js"
import { observeWorkerWrites } from "../proc/intrinsics/core.js"
import {
  catchAllOutcomes,
  runSwallowingGuest,
  signaledReader,
  signaledThreadChdir,
  swallowingGuests,
} from "./fixtures/guest-exit-run.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { TestVfs } from "./vfs-test-fs.js"

// A guest whose `catch_all` swallows everything still leaves its program for good when it exits,
// takes a fatal signal or is killed. Its own crashes, its own exceptions and an embedder's errors
// stay what they were.

useGlobalWorkerRestore(afterEach)
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** Where a guest notes that it ran on after the call that should have ended it. */
const RAN_ON = 0
const EXIT_CODE = 7

const ENCODINGS = {
  legacy: (call: string, caught: string) => `(try (do ${call}) (catch_all ${caught}))`,
  try_table: (call: string, caught: string) =>
    `(block $caught (try_table (catch_all $caught) ${call}) (br 1)) ${caught}`,
} as const

function host(options: Partial<WasiOptions> = {}): Wasi {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  return new Wasi({
    args: [],
    env: {},
    fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    ...options,
  })
}

/** Instantiate `wat` against `wasi` and run its `_start`. */
async function launch(wasi: Wasi, wat: string) {
  const module = new WebAssembly.Module(await compileWat("guest.wat", wat))
  const instance = new WebAssembly.Instance(module, wasi.imports(module))
  const ranOn = () => new Int32Array((instance.exports.memory as WebAssembly.Memory).buffer)[RAN_ON]
  return { instance, ranOn, run: () => wasi.launch(instance) }
}

const preamble = `
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))`
const memory = `(memory (export "memory") 1)`
const ranOn = `(i32.store (i32.const ${RAN_ON}) (i32.const 1))`

for (const [encoding, guard] of Object.entries(ENCODINGS)) {
  test(`a ${encoding} catch_all does not catch proc_exit`, async () => {
    const guest = await launch(
      host(),
      `(module ${preamble}
        ${memory}
        (func (export "_start")
          ${guard(`(call $exit (i32.const ${EXIT_CODE}))`, ranOn)}
          (drop (call $yield))))`,
    )
    expect(guest.run()).toBe(EXIT_CODE)
    expect(guest.ranOn()).toBe(0)
  })
}

for (const [next, later] of [
  ["calls the host again", `(drop (call $yield)) ${ranOn}`],
  ["returns", ""],
] as const)
  test(`a guest whose embedder swallowed its exit keeps its status when it ${next}`, async () => {
    let instance: WebAssembly.Instance | undefined
    let swallowed: unknown
    const wasi = host({
      namespaces: {
        embedder: {
          call() {
            try {
              ;(instance!.exports.leave as () => void)()
            } catch (error) {
              swallowed = error
            }
            return 0
          },
        },
      },
    })
    const guest = await launch(
      wasi,
      `(module ${preamble}
      (import "embedder" "call" (func $call (result i32)))
      ${memory}
      (func (export "leave") (call $exit (i32.const ${EXIT_CODE})))
      (func (export "_start")
        (drop (call $call))
        ${later}))`,
    )
    instance = guest.instance
    expect(guest.run()).toBe(EXIT_CODE)
    expect(swallowed).toBeInstanceOf(WebAssembly.RuntimeError)
    expect(guest.ranOn()).toBe(0)
  })

/** Each step around an import that can end the guest, beside the import itself. */
const steps: Readonly<Record<string, (end: () => never) => Partial<WasiOptions>>> = {
  "the guard before it": (guardImport) => ({ guardImport }),
  "the check of its error": (checkRefusal) => ({ checkRefusal }),
  "the memory copy checkpoint after it": (checkpoint) => {
    observeWorkerWrites({
      checkpoint,
      park: () => false,
      acknowledgeDrain() {},
      leavePark() {},
      resume() {},
      tryResume: () => true,
      refuse() {},
    })
    cleanup.push(() => observeWorkerWrites(undefined))
    return {}
  },
}
/** An import that succeeds and one that fails. */
const calls = { "a successful": "(call $yield)", "a failing": "(call $close (i32.const 99))" }

for (const [step, options] of Object.entries(steps))
  for (const [result, call] of Object.entries(calls)) {
    // Only an error is checked for a refusal.
    if (step === "the check of its error" && result === "a successful") continue
    test(`a catch_all around ${result} import does not catch an exit from ${step}`, async () => {
      const end = () => {
        throw new WasiExit(EXIT_CODE)
      }
      const guest = await launch(
        host(options(end)),
        `(module ${preamble}
          (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
          ${memory}
          (func (export "_start") ${ENCODINGS.try_table(`(drop ${call})`, ranOn)}))`,
      )
      expect(guest.run()).toBe(EXIT_CODE)
      expect(guest.ranOn()).toBe(0)
    })
  }

test("a guest's own trap, its own exceptions and an embedder's errors stay what they were", async () => {
  const embedderError = new Error("embedder")
  let instance: WebAssembly.Instance | undefined
  const wasi = host({
    namespaces: {
      embedder: {
        fail() {
          throw embedderError
        },
        reenter() {
          ;(instance!.exports.throw as () => void)()
          return 0
        },
      },
    },
  })
  const guest = await launch(
    wasi,
    `(module ${preamble}
      (import "embedder" "fail" (func $fail (result i32)))
      (import "embedder" "reenter" (func $reenter (result i32)))
      ${memory}
      (tag $jump)
      (func (export "throw") (throw $jump))
      (func (export "_start")
        (try (do (drop (call $fail))) (catch_all (i32.store (i32.const 4) (i32.const 1))))
        (try (do (drop (call $reenter))) (catch $jump (i32.store (i32.const 8) (i32.const 1))))
        (drop (call $yield))
        unreachable))`,
  )
  instance = guest.instance
  expect(() => guest.run()).toThrow(WebAssembly.RuntimeError)
  const words = new Int32Array((guest.instance.exports.memory as WebAssembly.Memory).buffer)
  expect([words[1], words[2]]).toEqual([1, 1])
})

test("only an exit leaves a catch_all, in both encodings", () => {
  const outcome = { exit: "left with its reason", error: "caught" }
  expect(catchAllOutcomes()).toEqual([
    { encoding: "legacy", ...outcome },
    { encoding: "try_table", ...outcome },
  ])
})

test("an image that could not trap still leaves at every later import", () => {
  const overflow = new RangeError("Maximum call stack size exceeded")
  let room = false
  const exit = new GuestExit(() => {
    if (room) throw new WebAssembly.RuntimeError("unreachable")
    throw overflow
  })
  const reason = new WasiExit(EXIT_CODE)
  const leave = exit.boundary(() => {
    throw reason
  })
  let reached = 0
  const later = exit.boundary(() => ++reached)
  // No handler catches the engine's own error while no JavaScript has caught it.
  expect(leave).toThrow(overflow)
  expect(later).toThrow(overflow)
  room = true
  expect(later).toThrow(WebAssembly.RuntimeError)
  expect(reached).toBe(0)
  expect(exit.reason(new WebAssembly.RuntimeError("the guest's own"))).toBe(reason)
})

// Through the real runtime and Workers.
for (const [image, guest] of Object.entries({
  "main image": signaledReader,
  "secondary thread": signaledThreadChdir,
}))
  test(
    `a killed guest's ${image} never sees the errno of a request that the kernel refused because it died`,
    async () => {
      const worker = new URL("./fixtures/refused-hold-worker.ts", import.meta.url)
      const { exit, ranOn } = await runSwallowingGuest(guest, true, { refused: worker })
      expect(exit).toMatchObject(guest.exit)
      expect(ranOn).toBe(false)
    },
    TEST_CAP_MS,
  )

for (const guest of swallowingGuests)
  test(
    `a guest that catches everything ends with ${guest.name}`,
    async () => {
      const { exit, ranOn, stderr, errors } = await runSwallowingGuest(guest, true)
      expect(exit).toMatchObject(guest.exit)
      expect(ranOn).toBe(false)
      expect(stderr).toBe("")
      expect(errors).toEqual([])
    },
    TEST_CAP_MS,
  )
