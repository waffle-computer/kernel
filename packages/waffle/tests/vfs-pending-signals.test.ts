import { afterEach, expect, test } from "bun:test"
import { EINTR } from "../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { Signal } from "../proc/types.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import { until } from "./fixtures/lazy-exec.js"

const TARGET = "tool"
const data = new TextEncoder().encode("abc")
const metadata = {
  mode: 0o755,
  size: BigInt(data.length),
  sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex"),
}
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** Just like a shell, the handler may itself need the filesystem. Exit with the syscall errno. */
function guest(signal: number, flags: number, before: boolean, dispatch: boolean) {
  const exportName = dispatch ? "__waffle_signal_dispatch" : "unbound"
  return compileWat(
    "pending-open.wat",
    `(module
    (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "path_filestat_get" (func $stat (param i32 i32 i32 i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32)(result i32)))
    (import "runtime_proc" "signal" (func $signal (param i32 i32)(result i32)))
    (import "runtime_proc" "signal_mask" (func $mask (param i32 i32 i32)(result i32)))
    (import "runtime_proc" "claim_signal" (func $claim (param i32)(result i32)))
    (memory (export "memory") 1)
    (data (i32.const 200) "${TARGET}")
    (func $report
      (i32.store (i32.const 100) (i32.const 200))
      (i32.store (i32.const 104) (i32.const 1))
      (drop (call $write (i32.const 1) (i32.const 100) (i32.const 1) (i32.const 108))))
    (func $lookup (result i32)
      (call $stat (i32.const 3) (i32.const 1) (i32.const 200) (i32.const ${TARGET.length}) (i32.const 320)))
    (func (export "${exportName}") (result i32)
      (if (i32.ne (call $claim (i32.const 64)) (i32.const ${signal})) (then (return (i32.const 0))))
      (if (call $lookup) (then (call $exit (i32.const 100))))
      (i32.store (i32.const 0) (i32.const 1))
      (call $report)
      (i32.const ${flags | DispatchFlags.RAN}))
    (func (export "_start")
      (drop (call $signal (i32.const ${signal}) (i32.const ${RuntimeSignalMode.HANDLE})))
      (if (i32.const ${Number(before)}) (then
        (call $report)
        (loop $again
          (drop (call $mask (i32.const 1) (i32.const 80) (i32.const 0)))
          (br_if $again (i32.eqz (i32.load (i32.const 0)))))
        (call $exit (call $lookup))))
      (call $exit (call $open (i32.const 3) (i32.const 1) (i32.const 200) (i32.const ${TARGET.length})
        (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 400)))))`,
  )
}

async function waiting(
  signal: number,
  flags: number = DispatchFlags.NONE,
  before = false,
  dispatch = true,
) {
  const runtime = createPreview1Runtime()
  cleanup.push(() => runtime.dispose())
  const fs = runtime.filesystem
  await fs.ready()
  const root = await fs.root("/")
  cleanup.push(() => root.close())
  const source = await guest(signal, flags, before, dispatch)
  await fs.writeFile("/reader", source, { mode: 0o755 })
  runtime.registerProgram("/reader", { adapter: "preview1", source })
  await root.createPending(TARGET, metadata)
  const downloads: AbortSignal[] = []
  fs.servePending(async (_, stop) => {
    downloads.push(stop)
    await new Promise<void>(() => {})
  })
  let reports = 0
  const child = runtime.spawn("/reader", [], {
    stdout: {
      onChunk: (chunk) => {
        reports += chunk.byteLength
      },
    },
  })
  await until(() => (before ? reports === 1 : downloads.length !== 0), "guest readiness")
  await child.signal(signal)
  if (dispatch) await until(() => reports === (before ? 2 : 1), "handler's nested stat")
  return { child, downloads, root }
}

test("a Ctrl-C already handled before stat needs no second signal or download", async () => {
  const { child, downloads } = await waiting(Signal.SIGINT, DispatchFlags.NONE, true)
  expect((await child.result).exit).toMatchObject({ kind: "exited", code: 0 })
  expect(downloads).toHaveLength(0)
})

test("Ctrl-C during a pending open withdraws the wait before running the handler", async () => {
  const { child, downloads } = await waiting(Signal.SIGINT)
  expect((await child.result).exit).toMatchObject({ kind: "exited", code: EINTR })
  await until(() => downloads[0]!.aborted, "last waiter to go")
})

test("a guest with no dispatcher can interrupt a pending open", async () => {
  const { child, downloads } = await waiting(Signal.SIGINT, DispatchFlags.NONE, false, false)
  expect((await child.result).exit).toMatchObject({ kind: "exited", code: EINTR })
  await until(() => downloads[0]!.aborted, "the unhandled wait to release")
})

for (const signal of [Signal.SIGINT, Signal.SIGCHLD, Signal.SIGALRM]) {
  test(
    "signal " + signal + " keeps the same pending open through a reentrant handler",
    async () => {
      const { child, downloads, root } = await waiting(
        signal,
        signal === Signal.SIGINT ? DispatchFlags.SA_RESTART : DispatchFlags.NONE,
      )
      const stage = await root.stageFile()
      await stage.write(data)
      await stage.finish()
      await root.fillPending(await root.stat(TARGET), stage, { durability: "visible" })
      expect((await child.result).exit).toMatchObject({ kind: "exited", code: 0 })
      expect(downloads).toHaveLength(1)
    },
  )
}
