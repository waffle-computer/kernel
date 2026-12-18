import { afterEach, expect, test } from "bun:test"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { Wasi } from "../core/index.js"
import type { Runtime } from "../runtime.js"
import { Signal } from "../proc/types.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import { TestVfs } from "./vfs-test-fs.js"

// A guest whose `catch_all` swallows everything still leaves its program for good when it exits,
// takes a fatal signal or is killed. Its own crashes, its own exceptions and an embedder's errors
// stay what they were.

const HANG_CAP_MS = 10_000
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** Where a guest notes that it ran on after the call that should have ended it. */
const RAN_ON = 0
const EXIT_CODE = 7
const HANDLER_EXIT_CODE = 9
const decoder = new TextDecoder()

const ENCODINGS = {
  legacy: (call: string, caught: string) => `(try (do ${call}) (catch_all ${caught}))`,
  "try_table": (call: string, caught: string) =>
    `(block $caught (try_table (catch_all $caught) ${call}) (br 1)) ${caught}`,
} as const

function host(namespaces?: Record<string, WebAssembly.ModuleImports>): Wasi {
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
    ...(namespaces ? { namespaces } : {}),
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

test("an embedder that swallows a nested guest's exit cannot keep the guest running", async () => {
  let instance: WebAssembly.Instance | undefined
  let swallowed: unknown
  const wasi = host({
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
  })
  const guest = await launch(
    wasi,
    `(module ${preamble}
      (import "embedder" "call" (func $call (result i32)))
      ${memory}
      (func (export "leave") (call $exit (i32.const ${EXIT_CODE})))
      (func (export "_start")
        (drop (call $call))
        ${ranOn}
        (drop (call $yield))))`,
  )
  instance = guest.instance
  expect(guest.run()).toBe(EXIT_CODE)
  expect(swallowed).toBeInstanceOf(WebAssembly.RuntimeError)
  expect(guest.ranOn()).toBe(0)
})

test("a guest's own trap, its own exceptions and an embedder's errors stay what they were", async () => {
  const embedderError = new Error("embedder")
  let instance: WebAssembly.Instance | undefined
  const wasi = host({
    embedder: {
      fail() {
        throw embedderError
      },
      reenter() {
        ;(instance!.exports.throw as () => void)()
        return 0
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

// Through the real runtime and Workers.

function runtime(): Runtime {
  const created = createPreview1Runtime()
  cleanup.push(() => created.dispose())
  return created
}

const workerPreamble = `
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
  (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 100) "reading\\0a")
  (data (i32.const 120) "ran on\\0a")
  (tag $jump)
  (func $emit (param $offset i32) (param $length i32)
    (i32.store (i32.const 56) (local.get $offset))
    (i32.store (i32.const 60) (local.get $length))
    (drop (call $fd_write (i32.const 1) (i32.const 56) (i32.const 1) (i32.const 64))))
  (func $read
    (call $emit (i32.const 100) (i32.const 8))
    (i32.store (i32.const 40) (i32.const 200))
    (i32.store (i32.const 44) (i32.const 1))
    (drop (call $fd_read (i32.const 0) (i32.const 40) (i32.const 1) (i32.const 48))))
  (func $ran_on (call $emit (i32.const 120) (i32.const 7)))`

/** A SIGUSR1 handler that runs `body`. */
const handler = (body: string) => `
  (func (export "__waffle_signal_dispatch") (result i32)
    (if (i32.ne (call $claim_signal (i32.const 64)) (i32.const ${Signal.SIGUSR1}))
      (then (return (i32.const ${DispatchFlags.NONE}))))
    ${body}
    (i32.const ${DispatchFlags.RAN}))`
const handleUsr1 = `(drop (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE})))`

async function spawn(wat: string) {
  const created = runtime()
  const bytes = await compileWat("guest.wat", wat)
  await created.filesystem.writeFile("/bin/guest", bytes, { mode: 0o755 })
  created.registerProgram("/bin/guest", { adapter: "preview1", source: bytes })
  let output = ""
  const handle = created.spawn("/bin/guest", [], {
    // Nothing ever arrives on stdin: a read waits until something ends the guest.
    stdin: new ReadableStream<Uint8Array>(),
    stdout: {
      onChunk: (chunk) => {
        output += decoder.decode(chunk)
      },
    },
  })
  const deadline = performance.now() + HANG_CAP_MS
  let ended: unknown
  void handle.result.then((result) => (ended = result))
  while (!output.includes("reading")) {
    if (ended) throw new Error(`the guest ended before it read: ${JSON.stringify(ended)}`)
    if (performance.now() >= deadline) throw new Error("timed out waiting for the guest to read")
    await Bun.sleep(5)
  }
  return { handle, output: () => output }
}

// Admission takes exceptions only in the standard encoding.
const caughtRead = `
  (func (export "_start")
    ${handleUsr1}
    (block (try_table (catch_all 0) (call $read)))
    (call $ran_on))`

test(
  "a catch_all does not catch a fatal signal that ends a blocking read",
  async () => {
    const guest = await spawn(`(module ${workerPreamble} ${handler("")} ${caughtRead})`)
    await guest.handle.signal(Signal.SIGTERM)
    expect((await guest.handle.result).exit).toMatchObject({
      kind: "signaled",
      code: Signal.SIGTERM,
    })
    expect(guest.output()).not.toContain("ran on")
  },
  HANG_CAP_MS * 2,
)

test(
  "a catch_all does not catch an exit from a signal handler",
  async () => {
    const guest = await spawn(
      `(module ${workerPreamble}
        ${handler(`(call $exit (i32.const ${HANDLER_EXIT_CODE}))`)}
        ${caughtRead})`,
    )
    await guest.handle.signal(Signal.SIGUSR1)
    expect((await guest.handle.result).exit).toMatchObject({
      kind: "exited",
      code: HANDLER_EXIT_CODE,
    })
    expect(guest.output()).not.toContain("ran on")
  },
  HANG_CAP_MS * 2,
)

test(
  "a jump out of a signal handler is still caught",
  async () => {
    const guest = await spawn(
      `(module ${workerPreamble}
        ${handler("(throw $jump)")}
        (func (export "_start")
          ${handleUsr1}
          (block (try_table (catch $jump 0) (call $read)))
          (call $ran_on)
          (call $exit (i32.const 0))))`,
    )
    await guest.handle.signal(Signal.SIGUSR1)
    expect((await guest.handle.result).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(guest.output()).toContain("ran on")
  },
  HANG_CAP_MS * 2,
)

test(
  "a catch_all does not catch a fatal raise",
  async () => {
    const guest = await spawn(
      `(module ${workerPreamble}
        (func (export "_start")
          (call $emit (i32.const 100) (i32.const 8))
          (block (try_table (catch_all 0)
            (drop (call $signal (i32.const ${Signal.SIGTERM}) (i32.const ${RuntimeSignalMode.RAISE})))))
          (call $ran_on)))`,
    )
    expect((await guest.handle.result).exit).toMatchObject({
      kind: "signaled",
      code: Signal.SIGTERM,
    })
    expect(guest.output()).not.toContain("ran on")
  },
  HANG_CAP_MS * 2,
)
