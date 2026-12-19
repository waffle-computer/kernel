import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { EBADF, EINTR } from "../core/control/errno.js"
import { RestartClass } from "../core/control/signal-restart.js"
import { O_CREAT } from "../core/wasi/preview1-flags.js"
import { signalBit } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import type { OpenRequest, OpenResult, OpenScenario } from "./fixtures/pending-open-worker.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

const guest = compileWat(
  "pending-replay.wat",
  `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32)(result i32)))
  (import "wasi_snapshot_preview1" "path_filestat_get" (func $stat (param i32 i32 i32 i32 i32)(result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32)(result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "env" "oflags" (global $oflags i32))
  (import "env" "exitCritical" (func $exitCritical))
  (memory (export "memory") 1)
  (data (i32.const 200) "toolpeer")
  (func (export "handle") (param $closing i32)(result i32) (local $errno i32)
    (local.set $errno (call $stat (i32.const 3) (i32.const 1) (i32.const 204) (i32.const 4) (i32.const 320)))
    (if (local.get $errno) (then (return (local.get $errno))))
    (if (local.get $closing) (then (return (call $close (i32.const 3)))))
    (i32.const 0))
  (func (export "_start")
    (call $open (i32.const 3) (i32.const 1) (i32.const 200) (i32.const 4)
      (global.get $oflags) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 400))
    (call $exitCritical)
    (call $exit)))`,
)

const STARTED = 1
async function open(scenario: OpenScenario) {
  const fs = new SharedFilesystem({ storage: "memory" })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  const root = await fs.root("/")
  cleanup.push(() => root.close())
  const bytes = new TextEncoder().encode("abc")
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  await root.createPending("tool", { mode: 0o777, size: BigInt(bytes.length), sha256 })
  await fs.writeFile("/peer", bytes)
  const downloads: AbortSignal[] = []
  const started = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  fs.servePending(async (_, signal) => {
    downloads.push(signal)
    Atomics.store(started, 0, STARTED)
    Atomics.notify(started, 0)
    await new Promise<void>(() => {})
  })
  const fill = async () => {
    const stage = await root.stageFile()
    await stage.write(bytes)
    await stage.finish()
    await root.fillPending(await root.stat("tool"), stage, { durability: "visible" })
  }
  const identity = fs.createIdentity()
  const connection = fs.connect(identity)
  const worker = new Worker(new URL("./fixtures/pending-open-worker.ts", import.meta.url).href)
  cleanup.push(async () => {
    worker.terminate()
    await fs.revoke(identity)
    fs.reap(identity)
  })
  const response = Promise.withResolvers<OpenResult>()
  worker.onmessage = ({ data }: MessageEvent<OpenResult | { fill: true } | { error: string }>) => {
    if ("fill" in data) return void fill().catch(response.reject)
    if ("error" in data) return response.reject(new Error(data.error))
    response.resolve(data)
  }
  worker.onerror = (event) => response.reject(new Error(event.message))
  const module = new WebAssembly.Module(await guest)
  worker.postMessage({ ...scenario, connection, started, module } satisfies OpenRequest, [
    connection.port,
  ])
  const result = await response.promise
  // A round trip drains earlier cancellation messages without revoking the guest.
  await root.stat("tool")
  expect(result.idle).toBe(true)
  expect(downloads).toHaveLength(1)
  return { ...result, aborted: downloads[0]!.aborted }
}

test("an unclaimed SIGALRM leaves the resumed open parked until SIGINT", async () => {
  const result = await open({ raw: true })
  expect(result).toMatchObject({ code: EINTR, handlers: 0, opens: 2, aborted: true })
  expect(result.pending).toBe(signalBit(Signal.SIGALRM) | signalBit(Signal.SIGINT))
})

for (const oflags of [0, O_CREAT]) {
  const path = oflags === O_CREAT ? "O_CREAT" : "existing"
  for (const deferred of [Signal.SIGALRM, Signal.SIGINT]) {
    const alarm = deferred === Signal.SIGALRM
    const signal = alarm ? "SIGALRM" : "SIGINT"
    test(`${path} open keeps the download decision through deferred ${signal}`, async () => {
      const result = await open({ deferred, oflags })
      expect(result).toMatchObject({
        code: EINTR,
        handlers: 1,
        opens: 1,
        pending: 0n,
        restartAtExit: alarm ? 1 : 0,
        recorded: [RestartClass.DOWNLOAD],
        dropGrants: [0],
        aborted: true,
      })
    })
  }
}

test("a stop on the initial open keeps its download through continue", async () => {
  const result = await open({ stopAt: 1 })
  expect(result).toMatchObject({ code: 0, handlers: 0, stops: 1, opens: 2, aborted: false })
})

test("a stop during a restarted open keeps the download and resumes under its new key", async () => {
  const result = await open({ stopAt: 2, restart: true })
  expect(result).toMatchObject({ code: 0, handlers: 1, stops: 1, opens: 3, aborted: false })
})

test("closing the directory in a handler cannot prevent the last waiter from cancelling", async () => {
  const result = await open({ close: true })
  expect(result).toMatchObject({
    code: EINTR,
    handlers: 1,
    opens: 1,
    dropGrants: [0],
    aborted: true,
  })
})

test("a restarted open checks the directory again after its handler closes it", async () => {
  const result = await open({ close: true, restart: true })
  expect(result).toMatchObject({
    code: EBADF,
    handlers: 1,
    opens: 2,
    dropGrants: [],
    aborted: true,
  })
})
