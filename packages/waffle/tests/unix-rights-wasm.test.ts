import { expect, test } from "bun:test"
import wabt from "wabt"
import { type Runtime, createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"

import type { LocalSocketEvent } from "../browser/net/local-listener.js"

const pair = "(call $check (call $pair (i32.const 3)(i32.const 1)(i32.const 0)(i32.const 0)))"
const connect = `(call $check (call $socket (i32.const 3)(i32.const 1)(i32.const 0)(i32.const 0)))
 (i32.store (i32.const 4)(i32.load (i32.const 0)))
 (call $check (call $connect (i32.load (i32.const 0))(i32.const 160)(i32.const 9)))`
const program = (setup: string) => `(module
(import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32)(result i32)))
(import "runtime_net" "connect" (func $connect (param i32 i32 i32)(result i32)))
(import "runtime_net" "socketpair" (func $pair (param i32 i32 i32 i32)(result i32)))
(import "runtime_net" "sendmsg" (func $send (param i32 i32 i32 i32 i32 i32 i32 i32 i32)(result i32)))
(import "runtime_net" "recvmsg" (func $recv (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32)(result i32)))
(import "runtime_proc" "pipe" (func $pipe (param i32)(result i32)))
(import "runtime_proc" "fd_cloexec" (func $cloexec (param i32 i32)(result i32)))
(import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32)(result i32)))
(import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32)(result i32)))
(import "wasi_snapshot_preview1" "fd_close" (func $close (param i32)(result i32)))
(import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
(memory (export "memory") 1)
(data (i32.const 128) "x")
(data (i32.const 160) "\\03/service")
(func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
(func (export "_start")
 ${setup}
 (call $check (call $pipe (i32.const 8)))
 (call $check (call $send (i32.load (i32.const 0))(i32.const 128)(i32.const 1)(i32.const 0)
  (i32.const 0)(i32.const 0)(i32.const 12)(i32.const 1)(i32.const 16)))
 (call $check (call $close (i32.load (i32.const 12))))
 (call $check (call $recv (i32.load (i32.const 4))(i32.const 132)(i32.const 1)(i32.const 0x40000000)
  (i32.const 0)(i32.const 0)(i32.const 20)(i32.const 1)(i32.const 24)(i32.const 28)(i32.const 32)))
 (if (i32.ne (i32.load (i32.const 32))(i32.const 1))(then (call $exit (i32.const 91))))
 (if (i32.ne (call $cloexec (i32.load (i32.const 20))(i32.const 2))(i32.const 1))(then (call $exit (i32.const 92))))
 (i32.store (i32.const 40)(i32.const 132))
 (i32.store (i32.const 44)(i32.const 1))
 (call $check (call $write (i32.load (i32.const 20))(i32.const 40)(i32.const 1)(i32.const 48)))
 (call $check (call $close (i32.load (i32.const 20))))
 (i32.store (i32.const 40)(i32.const 140))
 (call $check (call $read (i32.load (i32.const 8))(i32.const 40)(i32.const 1)(i32.const 48)))
 (if (i32.ne (i32.load8_u (i32.const 140))(i32.const 120))(then (call $exit (i32.const 93))))
 (call $check (call $read (i32.load (i32.const 8))(i32.const 40)(i32.const 1)(i32.const 48)))
 (if (i32.load (i32.const 48))(then (call $exit (i32.const 94))))
))`

async function run(runtime: Runtime, setup: string) {
  const wat = (await wabt()).parseWat("rights.wat", program(setup))
  try {
    const source = new Uint8Array(wat.toBinary({}).buffer)
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "rights",
        programs: [{ path: "/usr/bin/rights", source: async () => source }],
      }),
    ])
    const result = await runtime.run("/usr/bin/rights", [], { deadlineMs: 30000 })
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
  } finally {
    wat.destroy()
  }
}

test("a real Wasm guest closes the queued writer, adopts its replacement, writes and observes EOF", async () => {
  const runtime = createRuntime()
  try {
    await run(runtime, pair)
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("a local service forwards a pipe end through its private port and releases its writer", async () => {
  const runtime = createRuntime()
  try {
    const dir = await runtime.filesystem.directoryHandle("/")
    const network = await runtime.network()
    const listener = await network.listenLocal({
      directory: dir.handle,
      name: "service",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
    dir.release()
    const port = structuredClone(listener.port, { transfer: [listener.port] })
    let client = 0
    let handle = ""
    let pid = 0
    const replies: number[] = []
    port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
      if (data.op === "accepted") {
        client = data.client
        pid = data.credentials.pid
        port.postMessage({ op: "receive", id: 1, client, length: 1, capacity: 1 })
        return
      }
      replies.push(data.errno)
      if (data.id === 1 && data.handles?.[0]?.pipe) {
        handle = data.handles[0].id
        port.postMessage({ op: "send", id: 2, client, handles: [handle], data: data.data })
      }
      if (data.id === 2) port.postMessage({ op: "release", id: 3, handle })
    }
    try {
      await run(runtime, connect)
      expect(pid).toBeGreaterThan(0)
      expect(replies).toEqual([0, 0, 0])
    } finally {
      port.close()
      await listener.close()
    }
  } finally {
    await runtime.dispose()
  }
}, 60000)
