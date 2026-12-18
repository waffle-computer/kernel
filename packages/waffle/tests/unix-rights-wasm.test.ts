import { expect, test } from "bun:test"
import wabt from "wabt"
import { type Runtime, createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"

import { VfsReadRectsClient } from "../vfs/worker/read-rects-port.js"
import { EACCES, EBADF, EPIPE } from "../core/control/errno.js"
import { Errno } from "../vfs/errno.js"
import type {
  LocalSocketEvent,
  LocalSocketRequest,
  RuntimeLocalListener,
} from "../browser/net/local-listener.js"

const pair = "(call $check (call $pair (i32.const 3)(i32.const 1)(i32.const 0)(i32.const 0)))"
const connect = `(call $check (call $socket (i32.const 3)(i32.const 1)(i32.const 0)(i32.const 0)))
 (i32.store (i32.const 4)(i32.load (i32.const 0)))
 (call $check (call $connect (i32.load (i32.const 0))(i32.const 160)(i32.const 9)))`
const roundTrip = ` (call $check (call $pipe (i32.const 8)))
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
 (if (i32.load (i32.const 48))(then (call $exit (i32.const 94))))`
const program = (setup: string, body = roundTrip, shared = false) => `(module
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
(import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32)(result i32)))
(import "runtime_fs" "memfd_create" (func $memfd (param i32 i32 i32 i32)(result i32)))
(import "runtime_fs" "mmap_shared_attach" (func $attach (param i32 i32 i32 i64 i32)(result i32)))
(import "wasi_snapshot_preview1" "fd_filestat_set_size" (func $size (param i32 i64)(result i32)))
(import "wasi_snapshot_preview1" "fd_fdstat_set_rights" (func $rights (param i32 i64 i64)(result i32)))
${shared ? '(import "env" "memory" (memory 2 4 shared))(export "memory" (memory 0))' : '(memory (export "memory") 1)'}
(data (i32.const 128) "x")
(data (i32.const 160) "\\03/service")
(func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
(func $sendFd (param $slot i32)
 (call $check (call $send (i32.load (i32.const 0))(i32.const 128)(i32.const 1)(i32.const 0)
  (i32.const 0)(i32.const 0)(local.get $slot)(i32.const 1)(i32.const 16)))
 (call $check (call $close (i32.load (local.get $slot)))))
(func $next (param $capacity i32)
 (call $check (call $recv (i32.load (i32.const 0))(i32.const 132)(i32.const 1)(i32.const 0)
  (i32.const 0)(i32.const 0)(i32.const 20)(local.get $capacity)(i32.const 24)(i32.const 28)(i32.const 32)))
 (if (i32.ne (i32.load (i32.const 32))(local.get $capacity))(then (call $exit (i32.const 95)))))
(func $io (param $fd i32)(param $len i32)(param $writing i32)(result i32)
 (i32.store (i32.const 40)(i32.const 1024))
 (i32.store (i32.const 44)(local.get $len))
 (if (local.get $writing)
   (then (call $check (call $write (local.get $fd)(i32.const 40)(i32.const 1)(i32.const 48))))
   (else (call $check (call $read (local.get $fd)(i32.const 40)(i32.const 1)(i32.const 48)))))
 (i32.load (i32.const 48)))
(func (export "_start") (local $total i32)(local $n i32)(local $i i32)
 ${setup}
 ${body}
))`

async function run(
  runtime: Runtime,
  setup: string,
  body = roundTrip,
  shared = false,
  name = "rights",
) {
  const path = `/usr/bin/${name}`
  const wat = (await wabt()).parseWat("rights.wat", program(setup, body, shared), { threads: true })
  try {
    const source = new Uint8Array(wat.toBinary({}).buffer)
    await installPrograms(runtime, [
      defineProgramPackage({
        name,
        programs: [{ path, source: async () => source }],
      }),
    ])
    const result = await runtime.run(path, [], { deadlineMs: 30000 })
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

const received = "(i32.load (i32.const 20))"
const RESENDS = 20
/** Send the pipe end in `slot` RESENDS times, moving one byte through each received copy. */
const resend = (slot: number, writer: string, reader: string) => `
 (call $check (call $pipe (i32.const 8)))
 (loop $again
  (call $check (call $send (i32.load (i32.const 0))(i32.const 128)(i32.const 1)(i32.const 0)
   (i32.const 0)(i32.const 0)(i32.const ${slot})(i32.const 1)(i32.const 16)))
  (call $check (call $recv (i32.load (i32.const 4))(i32.const 132)(i32.const 1)(i32.const 0)
   (i32.const 0)(i32.const 0)(i32.const 20)(i32.const 1)(i32.const 24)(i32.const 28)(i32.const 32)))
  (if (i32.ne (call $io ${writer}(i32.const 1)(i32.const 1))(i32.const 1))(then (call $exit (i32.const 96))))
  (if (i32.ne (call $io ${reader}(i32.const 1)(i32.const 0))(i32.const 1))(then (call $exit (i32.const 97))))
  (call $check (call $close ${received}))
  (local.set $i (i32.add (local.get $i)(i32.const 1)))
  (br_if $again (i32.lt_u (local.get $i)(i32.const ${RESENDS}))))
 (call $check (call $close (i32.load (i32.const 12))))
 (if (call $io (i32.load (i32.const 8))(i32.const 1)(i32.const 0))(then (call $exit (i32.const 98))))`

test.each([
  ["write", resend(12, received, "(i32.load (i32.const 8))")],
  ["read", resend(8, "(i32.load (i32.const 12))", received)],
])(
  "a guest sends its pipe's %s end again after each received copy closed",
  async (_end, body) => {
    const runtime = createRuntime()
    try {
      await run(runtime, pair, body)
    } finally {
      await runtime.dispose()
    }
  },
  60000,
)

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

async function service(runtime: Runtime) {
  const dir = await runtime.filesystem.directoryHandle("/")
  try {
    const listener = await (
      await runtime.network()
    ).listenLocal({
      directory: dir.handle,
      name: "service",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
    const reader = new ReadableStream<LocalSocketEvent>({
      start(controller) {
        listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) =>
          controller.enqueue(data)
      },
    }).getReader()
    async function accept() {
      const { value } = await reader.read()
      if (value?.op !== "accepted") throw new Error("Expected client")
      return value.client
    }
    async function request(message: LocalSocketRequest) {
      listener.port.postMessage(message)
      const { value } = await reader.read()
      if (value?.op !== "reply") throw new Error("Expected reply")
      expect(value.errno).toBe(0)
      return value
    }
    async function send(client: number, handle?: string) {
      const result = await request({
        op: "send",
        id: 1,
        client,
        data: Uint8Array.of(1),
        handles: handle ? [handle] : [],
      })
      expect(result.count).toBe(1)
      if (handle) await listener.release(handle)
    }
    async function receive(client: number) {
      const result = await request({ op: "receive", id: 2, client, length: 1, capacity: 1 })
      expect(result.data).toEqual(Uint8Array.of(120))
      return result.handles?.[0]?.id
    }
    return { listener, accept, send, receive, request }
  } finally {
    dir.release()
  }
}

type Service = Awaited<ReturnType<typeof service>>
async function exercise(
  body: string,
  host: (s: Service, client: number, runtime: Runtime, guest: Promise<void>) => Promise<void>,
  shared = false,
) {
  const runtime = createRuntime()
  try {
    const s = await service(runtime)
    const guest = run(runtime, connect, body, shared)
    try {
      await Promise.all([guest, s.accept().then((client) => host(s, client, runtime, guest))])
    } finally {
      s.listener.port.close()
      await s.listener.close()
    }
  } finally {
    await runtime.dispose()
  }
}

const guestPipe = "(call $check (call $pipe2 (i32.const 8)(i32.const 0)))"
const receiveFd = "(call $next (i32.const 1))"
const waitByte = "(call $next (i32.const 0))"
const totalBytes = 256 * 1024
const writeAll = (fd: string) => `
 (memory.fill (i32.const 1024)(i32.const 37)(i32.const 4096))
 (loop $writeMore
  (local.set $n (call $io ${fd}(i32.const 4096)(i32.const 1)))
  (if (i32.eqz (local.get $n))(then (call $exit (i32.const 96))))
  (local.set $total (i32.add (local.get $total)(local.get $n)))
  (br_if $writeMore (i32.lt_u (local.get $total)(i32.const ${totalBytes}))))
 (call $check (call $close ${fd}))`
const readAll = (fd: string) => `
 (block $done (loop $readMore
  (local.set $n (call $io ${fd}(i32.const 4096)(i32.const 0)))
  (br_if $done (i32.eqz (local.get $n)))
  (local.set $i (i32.const 0))
  (loop $validate
    (if (i32.ne (i32.load8_u offset=1024 (local.get $i))(i32.const 37))(then (call $exit (i32.const 97))))
    (local.set $i (i32.add (local.get $i)(i32.const 1)))
    (br_if $validate (i32.lt_u (local.get $i)(local.get $n))))
  (local.set $total (i32.add (local.get $total)(local.get $n)))
  (br $readMore)))
 (if (i32.ne (local.get $total)(i32.const ${totalBytes}))(then (call $exit (i32.const 98))))
 (call $check (call $close ${fd}))`

async function drain(listener: RuntimeLocalListener, id: string) {
  let total = 0
  for (;;) {
    const bytes = await listener.readPipe(id, 16384)
    if (!bytes.length) break
    expect(bytes.every((byte) => byte === 37)).toBe(true)
    total += bytes.length
  }
  expect(total).toBe(totalBytes)
}

async function fill(listener: RuntimeLocalListener, id: string) {
  const chunk = new Uint8Array(65536).fill(37)
  let total = 0
  while (total < totalBytes) {
    const count = await listener.writePipe(id, chunk.subarray(0, totalBytes - total))
    expect(count).toBeGreaterThan(0)
    total += count
  }
}

test("guest drains a host pipe through backpressure and sees EOF", async () => {
  await exercise(receiveFd + readAll(received), async ({ listener, send }, client) => {
    const pipe = await listener.createPipe()
    await send(client, pipe.read)
    await fill(listener, pipe.write)
    await listener.release(pipe.write)
  })
}, 60000)

test("host drains four rings from a guest writer through EOF", async () => {
  await exercise(receiveFd + writeAll(received), async ({ listener, send }, client) => {
    const pipe = await listener.createPipe()
    await send(client, pipe.write)
    await drain(listener, pipe.read)
  })
}, 60000)

test("host reads a transferred guest pipe2 reader through EOF", async () => {
  await exercise(
    guestPipe + "(call $sendFd (i32.const 8))" + writeAll("(i32.load (i32.const 12))"),
    async ({ listener, receive }, client) => {
      const id = await receive(client)
      await drain(listener, id!)
    },
  )
}, 60000)

test("host writes a transferred pipe2 writer until its guest reader closes", async () => {
  await exercise(
    guestPipe +
      `
 (call $sendFd (i32.const 12))
 (drop (call $io (i32.load (i32.const 8))(i32.const 1)(i32.const 0)))
 (call $check (call $close (i32.load (i32.const 8))))
 `,
    async ({ listener, receive }, client, _runtime, guest) => {
      const id = (await receive(client))!
      expect(await listener.writePipe(id, Uint8Array.of(1))).toBe(1)
      await guest
      expect(await listener.writePipe(id, Uint8Array.of(2)).catch((e) => e)).toMatchObject({
        errno: EPIPE,
      })
    },
  )
}, 60000)

test("a pipe writer forwarded to a second guest survives release of both earlier copies", async () => {
  await exercise(
    guestPipe + "(call $sendFd (i32.const 12))" + readAll("(i32.load (i32.const 8))"),
    async (s, client, runtime) => {
      const id = await s.receive(client)
      const writer = run(runtime, connect, receiveFd + writeAll(received), false, "writer")
      await Promise.all([writer, s.accept().then((second) => s.send(second, id))])
    },
  )
}, 60000)

const memfd = "(call $check (call $memfd (i32.const 128)(i32.const 1)(i32.const 0)(i32.const 12)))"
test("file retention rejects an attenuated memfd and an expired transfer", async () => {
  await exercise(
    memfd +
      `
 (call $check (call $rights (i32.load (i32.const 12))(i64.const 64)(i64.const 0)))
 (call $sendFd (i32.const 12))
 `,
    async ({ receive, listener }, client) => {
      const id = (await receive(client))!
      expect(await listener.retainReadFileHandle(id).catch((e) => e)).toMatchObject({
        errno: EACCES,
      })
      await listener.release(id)
      expect(await listener.retainReadFileHandle(id).catch((e) => e)).toMatchObject({
        errno: EBADF,
      })
    },
  )
}, 60000)

test("a private rectangle port sees live memfd stores after close and survives producer exit", async () => {
  await exercise(
    memfd +
      `
 (call $check (call $size (i32.load (i32.const 12))(i64.const 65536)))
 (call $check (call $attach (i32.load (i32.const 12))(i32.const 65536)(i32.const 65536)(i64.const 0)(i32.const 64)))
 (i32.store (i32.const 65548)(i32.const 0x04030201))
 (call $sendFd (i32.const 12))
 ${waitByte}
 (i32.store (i32.const 65548)(i32.const 0x08070605))
 (call $check (call $send (i32.load (i32.const 0))(i32.const 128)(i32.const 1)(i32.const 0)
  (i32.const 0)(i32.const 0)(i32.const 0)(i32.const 0)(i32.const 16)))
 ${waitByte}
 `,
    async ({ receive, listener, send, request }, client, runtime, guest) => {
      const id = (await receive(client))!
      const file = await listener.retainReadFileHandle(id)
      const external = await listener.retainReadFileHandle(id)
      await runtime.filesystem.closeReadFileHandle(external)
      expect(await listener.closeReadFileHandle(external).catch((e) => e)).toMatchObject({
        errno: EBADF,
      })
      const retained = await request({ op: "retainReadFileHandle", id: 3, handle: id })
      await listener.release(id)
      const port = new VfsReadRectsClient(await runtime.filesystem.createReadRectsPort())
      const pixels = async (handle: number) =>
        new Uint8Array(
          await port.readRects({
            handle,
            offset: 0,
            width: 2,
            height: 2,
            stride: 8,
            bytesPerPixel: 4,
            rects: [{ x: 1, y: 1, width: 1, height: 1 }],
          }),
        )
      try {
        expect(await pixels(file)).toEqual(Uint8Array.of(1, 2, 3, 4))
        await send(client)
        await receive(client)
        expect(await pixels(file)).toEqual(Uint8Array.of(5, 6, 7, 8))
        await send(client)
        await guest
        expect(await pixels(file)).toEqual(Uint8Array.of(5, 6, 7, 8))
        await listener.closeReadFileHandle(file)
        expect(await pixels(file).catch((e) => e)).toMatchObject({ errno: Errno.EBADF })
        expect(await pixels(retained.file!)).toEqual(Uint8Array.of(5, 6, 7, 8))
        await listener.close()
        expect(await pixels(retained.file!).catch((e) => e)).toMatchObject({ errno: Errno.EBADF })
      } finally {
        port.close()
      }
    },
    true,
  )
}, 60000)
