import { afterEach, describe, expect, test } from "bun:test"
import wabt from "wabt"
import {
  GPU_TERMINAL,
  OPEN_CONTROL_BYTES,
  OpenClaim,
  OpenControl,
  OpenStatus,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
  ReaderControl,
  ReaderLock,
  SHARED_GRAPHICS_CONNECTION_ID,
} from "../browser/display/protocol.js"
import {
  GPU_COMPLETION_HEADER_BYTES,
  gpuPayloadLayout,
} from "../browser/display/generated/graphics-layout.js"
import { createGraphicsGuest } from "../browser/gpu/guest.js"
import { RecordRing } from "../browser/gpu/ring.js"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { EBUSY, EPIPE } from "../core/control/errno.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const compiler = await wabt()

const COMMAND_BYTES = 4096
const COMPLETION_BYTES = 4096
const REPLY_KIND_CLOSED = 12

interface ThreadedWatOptions {
  readonly initialPages?: number
  readonly maxPages?: number
  readonly gpuImports?: boolean
  readonly execImport?: boolean
  readonly dataSegments?: string
  readonly startBody: string
  readonly threadBody: string
}

function compileThreadedWat(options: ThreadedWatOptions): Uint8Array<ArrayBuffer> {
  const initial = options.initialPages ?? 2
  const maximum = options.maxPages ?? 512
  const gpuImports =
    options.gpuImports !== false
      ? `
    (import "runtime_gpu" "open" (func $gpu_open (param i32 i32) (result i32)))
    (import "runtime_gpu" "append" (func $gpu_append (param i32 i32 i32) (result i32)))
    (import "runtime_gpu" "completions" (func $gpu_completions (param i32 i32 i32 i64 i32) (result i32)))
    (import "runtime_gpu" "payload" (func $gpu_payload (param i32 i32 i32 i32) (result i32)))
    (import "runtime_gpu" "close" (func $gpu_close (param i32) (result i32)))`
      : ""
  const execImport = options.execImport
    ? `
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "runtime_fs" "cwd_route" (func (result i32)))`
    : ""
  const wat = compiler.parseWat(
    "threaded-gpu.wat",
    `(module
      (import "env" "memory" (memory ${initial} ${maximum} shared))
      (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      ${gpuImports}
      ${execImport}
      ${options.dataSegments ?? ""}
      (func $spin_eq (param $addr i32) (param $expected i32)
        (block $done
          (loop $wait
            (br_if $done (i32.eq (i32.atomic.load (local.get $addr)) (local.get $expected)))
            (drop (call $yield))
            (br $wait))))
      (func (export "_start")
        ${options.startBody})
      (func (export "wasi_thread_start") (param $tid i32) (param $arg i32)
        ${options.threadBody}))`,
    { threads: true },
  )
  try {
    return new Uint8Array(wat.toBinary({}).buffer)
  } finally {
    wat.destroy()
  }
}

describe("Multi-threaded GPU attachment & admission", () => {
  test("preview1 ABI admits threaded GPU modules while refusing private commands", () => {
    const wasm = compileThreadedWat({
      maxPages: 1024,
      startBody: "",
      threadBody: "",
    })
    expect(inspectDefaultLauncherAbi(wasm, { rewritten: false })).toEqual({ valid: true })
    expect(inspectDefaultLauncherAbi(wasm, { rewritten: false, privateCommand: true })).toEqual({
      valid: false,
      reason: "stock commands require private, defined memory",
    })
  })

  test("reader exclusion is never bypassed on a terminal ring with queued replies", () => {
    const channel = new MessageChannel()
    cleanups.push(() => {
      channel.port1.close()
      channel.port2.close()
    })
    const revocation = new SharedArrayBuffer(64)
    const control = new SharedArrayBuffer(OPEN_CONTROL_BYTES)
    const commands = new SharedArrayBuffer(COMMAND_BYTES + RECORD_RING_HEADER_BYTES)
    const replies = new SharedArrayBuffer(COMPLETION_BYTES + RECORD_RING_HEADER_BYTES)
    const arena = new SharedArrayBuffer(gpuPayloadLayout.byteLength)
    const readerControl = new SharedArrayBuffer(READER_CONTROL_BYTES)

    // Pre-mark connection open and enqueue one closed completion record, then terminate reply ring.
    const ctrl = new Int32Array(control)
    Atomics.store(ctrl, OpenControl.status, OpenStatus.open)
    Atomics.store(ctrl, OpenControl.claim, OpenClaim.open)
    const replyRing = new RecordRing(replies, GPU_COMPLETION_HEADER_BYTES)
    const writerResult = replyRing.tryAcquireWriter()
    if (writerResult.kind !== "acquired") throw new Error("expected writer")
    const closedRecord = new Uint8Array(24)
    const view = new DataView(closedRecord.buffer)
    view.setUint16(0, REPLY_KIND_CLOSED, true)
    view.setUint32(4, 24, true)
    view.setUint32(16, GPU_TERMINAL.closed, true)
    expect(writerResult.writer.tryWrite(closedRecord).kind).toBe("written")
    writerResult.writer.release()
    replyRing.terminate(GPU_TERMINAL.closed)

    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
    const guest = createGraphicsGuest(
      {
        port: channel.port2,
        gpu: true,
        primary: true,
        revocation,
        surfaces: [],
        commandBytes: COMMAND_BYTES,
        completionBytes: COMPLETION_BYTES,
        shared: {
          id: SHARED_GRAPHICS_CONNECTION_ID,
          control,
          commands,
          replies,
          arena,
          readerControl,
        },
      },
      () => memory,
      () => {},
    )
    const gpuImports = guest.imports.runtime_gpu as {
      completions: (id: number, ptr: number, len: number, ns: bigint, written: number) => number
    }
    const readerView = new Int32Array(readerControl)
    // Simulate another thread holding READER lock while ring is terminal with queued replies.
    Atomics.store(readerView, ReaderControl.lock, ReaderLock.held)
    expect(gpuImports.completions(1, 64, 128, 0n, 0)).toBe(-EBUSY)

    // Once released, the next reader drains the queued closed record and then observes -EPIPE.
    Atomics.store(readerView, ReaderControl.lock, ReaderLock.free)
    expect(gpuImports.completions(1, 64, 128, 0n, 0)).toBe(0)
    expect(new DataView(memory.buffer).getUint32(0, true)).toBe(24)
    expect(gpuImports.completions(1, 64, 128, 0n, 0)).toBe(-EPIPE)
    expect(Atomics.load(readerView, ReaderControl.lock)).toBe(ReaderLock.free)
    guest.detach()
  })
})
