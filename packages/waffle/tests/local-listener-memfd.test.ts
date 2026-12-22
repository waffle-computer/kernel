import { expect, test } from "bun:test"
import { ECANCELED, EINVAL } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { FileSeal } from "../core/wasi/memfd-seals.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { LocalSocketRequest } from "../browser/net/local-listener.js"
import type { SocketKernelBridge } from "../browser/net/socket-router.js"
import { NET_DOMAIN_UNIX, NET_TYPE_STREAM } from "../browser/net/socket-lane-layout.js"
import { encodeWireSockAddr } from "../browser/net/wire-sock-addr.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import type { VfsOpenFile } from "../vfs/ofd.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import {
  FcntlFdCmd,
  LaneSupervisor,
  VfsGuestClient,
  VfsKernelDispatcher,
} from "../vfs/transport/index.js"
import { guestFdAddSeals, guestFdGetSeals } from "../vfs/transport/guest-client-shared.js"
import { ROOT_CALLER, type CallerContext, type ContextKey } from "../vfs/types.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { SocketTransfers } from "../vfs/worker/socket-transfers.js"
import {
  attachLocalListenerQueue,
  decodeMemfdReceiverFrame,
  openLocalServiceSession,
} from "./fixtures/local-listener-session.js"
import { buildHostMemfdReceiverWasm, buildMemfdParityWasm } from "./fixtures/memfd-parity-guest.js"
import { createNetHarness } from "./fixtures/n1-socket-harness.js"
import { expectVfsErrno } from "./fixtures/shared-mmap-harness.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

async function runHostMemfdRoundTrip(
  runtime: Runtime,
  payload: Uint8Array,
  options?: { readonly name?: string },
): Promise<{ readonly readlink: string; readonly body: Uint8Array }> {
  const session = await openLocalServiceSession(runtime)
  const { listener, nextEvent } = session
  const sendRequest = async (req: LocalSocketRequest) => {
    listener.port.postMessage(req)
    const ev = await nextEvent()
    if (ev.op !== "reply") throw new Error(`Expected reply, got ${ev.op}`)
    expect(ev.errno).toBe(0)
    return ev
  }
  try {
    const handle = await listener.createMemfd(payload, options)
    const guestPromise = runtime.run("/usr/bin/host-memfd-receiver", [], {
      deadlineMs: 30000,
      stdout: { limitBytes: 128 * 1024 },
    })
    const accepted = await nextEvent()
    if (accepted.op !== "accepted") throw new Error(`Expected accepted, got ${accepted.op}`)
    await sendRequest({
      op: "send",
      id: 1,
      client: accepted.client,
      data: Uint8Array.of(1),
      handles: [handle],
    })
    await listener.release(handle)
    const result = await guestPromise
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
    return decodeMemfdReceiverFrame(result.stdout.bytes)
  } finally {
    await session.close()
  }
}

test("real Wasm guest verifies memfd_create raw names, /proc/self/fd/N, MFD_NOEXEC_SEAL, and F_SEAL_EXEC", async () => {
  const runtime = createRuntime()
  try {
    const source = await buildMemfdParityWasm()
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "memfd-parity",
        programs: [{ path: "/usr/bin/memfd-parity", source: async () => source }],
      }),
    ])
    const result = await runtime.run("/usr/bin/memfd-parity", [], { deadlineMs: 30000 })
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("RuntimeLocalListener.createMemfd delivers immutable sealed O_RDONLY memfds to a real Wasm guest", async () => {
  const runtime = createRuntime()
  try {
    const receiverWasm = await buildHostMemfdReceiverWasm()
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "host-memfd-receiver",
        programs: [{ path: "/usr/bin/host-memfd-receiver", source: async () => receiverWasm }],
      }),
    ])

    const defaultRes = await runHostMemfdRoundTrip(runtime, enc.encode("default-host-payload"))
    expect(defaultRes.readlink).toBe("/memfd:host (deleted)")
    expect(dec.decode(defaultRes.body)).toBe("default-host-payload")

    const namedPayload = new Uint8Array(70_000)
    for (let i = 0; i < namedPayload.byteLength; i++) namedPayload[i] = (i * 31) & 0xff
    const namedRes = await runHostMemfdRoundTrip(runtime, namedPayload, {
      name: "xkb-keymap",
    })
    expect(namedRes.readlink).toBe("/memfd:xkb-keymap (deleted)")
    expect(namedRes.body).toEqual(namedPayload)

    const emptyRes = await runHostMemfdRoundTrip(runtime, new Uint8Array(0), {
      name: "",
    })
    expect(emptyRes.readlink).toBe("/memfd: (deleted)")
    expect(emptyRes.body.byteLength).toBe(0)
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("RuntimeLocalListener.createMemfd reports O_RDONLY via F_GETFL and validates inputs", async () => {
  const h = await createNetHarness()
  const dir = await h.fs.directoryHandle("/")
  let listener: Awaited<ReturnType<typeof h.router.listenLocal>> | undefined
  try {
    listener = await h.router.listenLocal({
      directory: dir.handle,
      name: "service",
      credentials: { pid: 99, uid: 1000, gid: 1000 },
    })
    dir.release()
    const { nextEvent: next } = attachLocalListenerQueue(listener)

    // Validation: embedded NUL, >249 UTF-8 bytes (ASCII and multi-byte), non-Uint8Array.
    expect(
      await listener.createMemfd(enc.encode("x"), { name: "bad\0name" }).catch((e) => e),
    ).toMatchObject({ errno: EINVAL })
    expect(
      await listener.createMemfd(enc.encode("x"), { name: "a".repeat(250) }).catch((e) => e),
    ).toMatchObject({ errno: EINVAL })
    expect(
      await listener.createMemfd(enc.encode("x"), { name: "\u2603".repeat(84) }).catch((e) => e),
    ).toMatchObject({ errno: EINVAL })
    expect(
      await listener.createMemfd("not-bytes" as unknown as Uint8Array).catch((e) => e),
    ).toMatchObject({ errno: EINVAL })

    const handle = await listener.createMemfd(enc.encode("sealed-bytes"), { name: "keymap" })
    const w = await h.spawnWorker()
    const { fd: sock } = await w.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    })
    const addr = encodeWireSockAddr({ domain: NET_DOMAIN_UNIX, path: "/service" })!
    expect(await w.call({ op: "connect", fd: sock, addr })).toEqual({ errno: 0 })
    const accepted = await next()
    if (accepted.op !== "accepted") throw new Error("Expected accepted")

    listener.port.postMessage({ op: "read", id: 1, handle, offset: 0n, length: 6 })
    expect(await next()).toMatchObject({ errno: 0, data: enc.encode("sealed") })

    listener.port.postMessage({
      op: "send",
      id: 2,
      client: accepted.client,
      data: enc.encode("k"),
      handles: [handle],
    })
    expect(await next()).toMatchObject({ errno: 0, count: 1 })
    await listener.release(handle)

    const got = await w.call<{ errno: number; fds: number[] }>({
      op: "recvmsg",
      fd: sock,
      len: 16,
      capacity: 1,
      flags: 0,
    })
    expect(got.errno).toBe(0)
    expect(got.fds).toHaveLength(1)
    const receivedFd = got.fds[0]!

    // Verify WASI rights are read-only, read starts at offset 0, and write is denied.
    const fdstat = await w.call<{ errno: number; rightsBase: string }>({
      op: "wasiFdstatGet",
      fd: receivedFd,
    })
    expect(fdstat.errno).toBe(0)
    const rights = BigInt(`0x${fdstat.rightsBase}`)
    expect((rights & RIGHT_FD_READ) !== 0n).toBe(true)
    expect((rights & RIGHT_FD_WRITE) !== 0n).toBe(false)
    expect(await w.call({ op: "wasiRead", fd: receivedFd, len: 32 })).toMatchObject({
      errno: 0,
      data: enc.encode("sealed-bytes"),
    })
    expect(
      await w.call({ op: "wasiWrite", fd: receivedFd, data: enc.encode("no") }),
    ).not.toMatchObject({ errno: 0 })
  } finally {
    if (listener) {
      await listener.close()
      listener.port.close()
    }
    dir.release()
    await h.dispose()
  }
}, 30000)

test("SocketTransfers CREATE_TRANSFER_MEMFD handles partial writes, fails zero-progress writes, and rolls back quota exhaustion", async () => {
  const budget = new TmpfsBudget(16 * 1024)
  const root = new TmpfsDriver({ volumeId: "transfer-memfd-root", budget })
  let writeMode: "normal" | "partial" | "zero-progress" = "normal"

  class ControlledMemfdEngine extends VfsEngine {
    override createMemfd(
      caller: CallerContext,
      allowSealing: boolean,
      name?: Uint8Array,
      noexecSeal = false,
    ): VfsOpenFile {
      const inner = super.createMemfd(caller, allowSealing, name, noexecSeal)
      if (writeMode === "normal") return inner
      let calls = 0
      const mode = writeMode
      return {
        ...inner,
        async write(bytes, options) {
          calls++
          if (mode === "zero-progress" && calls > 1) return 0
          const chunk = bytes.subarray(0, Math.min(3, bytes.byteLength))
          return inner.write(chunk, options)
        },
      }
    }
  }

  const engine = new ControlledMemfdEngine({ tmpfsBudget: budget })
  await engine.mount({ at: "/", driver: root, type: "tmpfs" })
  const table = new FsContextTable(engine)
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable: table })
  const lane = supervisor.admitLane()
  const ch = new MessageChannel()
  const contextKey = 1 as ContextKey
  const caller = { ...ROOT_CALLER, contextKey }
  const proc = table.createProcess({ contextKey, task: { taskPid: contextKey }, caller })
  dispatcher.attachLane(lane.view, ch.port1, { caller })
  const guest = new VfsGuestClient({
    laneId: lane.view.laneId,
    sab: lane.view.sab,
    doorbellPort: ch.port2,
    ownerEpoch: lane.ownerEpoch,
    caller,
  })
  const transfers = new SocketTransfers(table, {} as never, {} as never, {} as never, engine)

  try {
    // Warm lazy memfd mount once, then release and capture baseline budget.
    const warmup = await transfers.dispatch({
      type: KernelRequestType.CREATE_TRANSFER_MEMFD,
      id: 1,
      params: { bytes: new Uint8Array(enc.encode("init")), name: "warmup" },
    })
    expect(warmup.response.ok).toBe(true)
    const warmupId = (warmup.response as { ok: true; result: string }).result
    await transfers.dispatch({
      type: KernelRequestType.CLOSE_TRANSFER_HANDLE,
      id: 2,
      params: warmupId,
    })
    const baselineUsed = budget.used

    // 1. Partial writes (3 bytes per call) complete the full buffer, seal it, and transfer as
    // O_RDONLY at offset 0 with zero leaked RW construction ref.
    writeMode = "partial"
    const partialRes = await transfers.dispatch({
      type: KernelRequestType.CREATE_TRANSFER_MEMFD,
      id: 3,
      params: { bytes: new Uint8Array(enc.encode("abcdefghij")), name: "partial" },
    })
    expect(partialRes.response.ok).toBe(true)
    const partialId = (partialRes.response as { ok: true; result: string }).result
    expect(budget.used).toBeGreaterThan(baselineUsed)

    await transfers.dispatch({
      type: KernelRequestType.RETAIN_TRANSFER_FDS,
      id: 4,
      params: { token: "tok-1", source: { handles: [partialId] } },
    })
    const installed = await transfers.dispatch({
      type: KernelRequestType.INSTALL_RECEIVED_FDS,
      id: 5,
      params: {
        token: "tok-1",
        transaction: "tx-1",
        capacity: 1,
        cloexec: false,
        context: { contextKey, contextIncarnation: proc.incarnation },
      },
    })
    expect(installed.response.ok).toBe(true)
    const guestFd = (installed.response as { ok: true; result: { slots: { fd: number }[] } }).result
      .slots[0]!.fd
    await transfers.dispatch({
      type: KernelRequestType.RELEASE_TRANSFER_FDS,
      id: 6,
      params: "tok-1",
    })
    await transfers.dispatch({
      type: KernelRequestType.CLOSE_TRANSFER_HANDLE,
      id: 7,
      params: partialId,
    })

    // Verify F_GETFL reports O_RDONLY (0), sequential read starts at offset 0, seals are set,
    // and writes + F_ADD_SEALS are denied.
    expect(await guest.fcntlFd(guestFd, FcntlFdCmd.F_GETFL)).toBe(0n)
    expect(await guestFdGetSeals(guest, guestFd)).toBe(
      FileSeal.SHRINK | FileSeal.GROW | FileSeal.WRITE | FileSeal.SEAL,
    )
    await expectVfsErrno(guestFdAddSeals(guest, guestFd, FileSeal.EXEC), Errno.EPERM)
    await expectVfsErrno(guest.write(guestFd, enc.encode("no")), Errno.EACCES)
    const seqRead = new Uint8Array(16)
    const readCount = await guest.read(guestFd, seqRead)
    expect(dec.decode(seqRead.subarray(0, readCount))).toBe("abcdefghij")

    // Closing the guest fd drops the last ref -> budget returns to exact baseline (no leaked RW ref).
    await guest.closeFd(guestFd)
    expect(budget.used).toBe(baselineUsed)

    // 2. Zero-progress write fails immediately with EIO and reclaims all allocated pages & inode.
    writeMode = "zero-progress"
    let zeroErr: unknown
    try {
      await transfers.dispatch({
        type: KernelRequestType.CREATE_TRANSFER_MEMFD,
        id: 8,
        params: { bytes: new Uint8Array(enc.encode("0123456789")), name: "stalled" },
      })
    } catch (err) {
      zeroErr = err
    }
    expect(zeroErr).toBeInstanceOf(VfsErrnoError)
    expect((zeroErr as VfsErrnoError).errno).toBe(Errno.EIO)
    expect(budget.used).toBe(baselineUsed)

    // 3. Tmpfs quota exhaustion fails with ENOSPC and reclaims all allocated pages & inode.
    writeMode = "normal"
    let quotaErr: unknown
    try {
      await transfers.dispatch({
        type: KernelRequestType.CREATE_TRANSFER_MEMFD,
        id: 9,
        params: { bytes: new Uint8Array(32 * 1024), name: "too-big" },
      })
    } catch (err) {
      quotaErr = err
    }
    expect(quotaErr).toBeInstanceOf(VfsErrnoError)
    expect((quotaErr as VfsErrnoError).errno).toBe(Errno.ENOSPC)
    expect(budget.used).toBe(baselineUsed)
  } finally {
    await transfers.closeAll()
    guest.close()
    await dispatcher.close()
    ch.port1.close()
    ch.port2.close()
  }
})

test("listener.close racing createMemfd rejects with ECANCELED and closes the transfer handle", async () => {
  const created = Promise.withResolvers<string>()
  const releaseReply = Promise.withResolvers<void>()
  const closedIds: string[] = []
  let readAfterCloseErr: unknown

  let rawBridge: SocketKernelBridge | undefined
  const h = await createNetHarness({
    wrapBridge: (base) => {
      rawBridge = base
      return {
        ...base,
        async createTransferMemfd(params) {
          const id = await base.createTransferMemfd(params)
          created.resolve(id)
          await releaseReply.promise
          return id
        },
        async closeTransferHandle(id) {
          closedIds.push(id)
          await base.closeTransferHandle(id)
        },
      }
    },
  })
  const dir = await h.fs.directoryHandle("/")
  let listener: Awaited<ReturnType<typeof h.router.listenLocal>> | undefined
  try {
    listener = await h.router.listenLocal({
      directory: dir.handle,
      name: "race-service",
      credentials: { pid: 55, uid: 1000, gid: 1000 },
    })
    dir.release()

    const pending = listener.createMemfd(enc.encode("racing-bytes"), { name: "race" })
    const createdId = await created.promise
    const closing = listener.close()
    releaseReply.resolve()

    expect(await pending.catch((e) => e)).toMatchObject({ errno: ECANCELED })
    await closing
    expect(closedIds).toContain(createdId)

    // Verify the handle is genuinely gone in the kernel.
    try {
      await rawBridge!.readTransferFile({ id: createdId, offset: 0n, length: 16 })
    } catch (err) {
      readAfterCloseErr = err
    }
    expect(readAfterCloseErr).toMatchObject({ errno: Errno.EBADF })
  } finally {
    if (listener) {
      await listener.close()
      listener.port.close()
    }
    dir.release()
    await h.dispose()
  }
}, 30000)

test("undeliverable CREATE_TRANSFER_MEMFD reply rolls back handle and tmpfs budget", async () => {
  let capturedBudget: TmpfsBudget | undefined
  const host = new VfsKernelWorkerHost(undefined, {
    createEngine: (budget) => {
      capturedBudget = budget
      return new VfsEngine({ tmpfsBudget: budget })
    },
  })
  try {
    await host.handleRequest({
      type: KernelRequestType.INIT,
      id: 1,
      config: { mounts: [{ at: "/", type: "tmpfs" }] },
    })

    // Warm lazy memfd mount and close to establish baseline.
    const warm = await host.handleRequest({
      type: KernelRequestType.CREATE_TRANSFER_MEMFD,
      id: 2,
      params: { bytes: new Uint8Array(enc.encode("warm")), name: "warm" },
    })
    expect(warm.response.ok).toBe(true)
    const warmId = (warm.response as { ok: true; result: string }).result
    await host.handleRequest({
      type: KernelRequestType.CLOSE_TRANSFER_HANDLE,
      id: 3,
      params: warmId,
    })
    const baselineUsed = capturedBudget!.used

    let createdId = ""
    let deliverFailed = false
    try {
      await host.handleRequest(
        {
          type: KernelRequestType.CREATE_TRANSFER_MEMFD,
          id: 4,
          params: { bytes: new Uint8Array(12_288).fill(7), name: "undeliverable" },
        },
        async (handled) => {
          if (handled.response.ok) createdId = handled.response.result as string
          throw new Error("Simulated undeliverable reply")
        },
      )
    } catch {
      deliverFailed = true
    }

    expect(deliverFailed).toBe(true)
    expect(createdId).not.toBe("")
    expect(capturedBudget!.used).toBe(baselineUsed)

    const readAfterRollback = await host.handleRequest({
      type: KernelRequestType.READ_TRANSFER_FILE,
      id: 5,
      params: { id: createdId, offset: 0n, length: 16 },
    })
    expect(readAfterRollback.response).toMatchObject({ ok: false, errno: Errno.EBADF })
  } finally {
    await host.handleRequest({ type: KernelRequestType.DISPOSE, id: 99 })
  }
})
