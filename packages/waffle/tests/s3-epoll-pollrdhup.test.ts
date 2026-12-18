import { afterEach, describe, expect, test } from "bun:test"
import { EFAULT, EINTR, ENOMEM, ENOSYS, EPERM, EPIPE } from "../core/control/errno.js"
import { NO_THREAD_SIGNAL } from "../core/control/park-lane.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import {
  DescriptorTable,
  OpenDescription,
  type Readiness,
  type Stream,
} from "../core/descriptors.js"
import { FilesystemError } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js"
import { Wasi } from "../core/wasi.js"
import {
  CLOCK_MONOTONIC,
  EVENTTYPE_FD_RDHUP,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
} from "../core/wasi/constants.js"
import {
  EPOLL_EVENT_BYTES,
  EPOLL_MAX_ITEMS_PER_INSTANCE,
  EPOLL_MAX_VALID_EVENTS,
  EP_PRIVATE_BITS,
  EpollCreateFlag,
  EpollCtlOp,
  EpollEventFlag,
  EventfdFlag,
} from "../core/wasi/event-fd-constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import {
  EVENTRWFLAGS_RDHUP,
  EVENTRWFLAGS_REVENTS,
  pollEventFlags,
  socketPollState,
} from "../core/wasi/poll-state.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js"
import { NetNamespace } from "../browser/net/namespace.js"
import {
  NET_POLL_ERROR,
  NET_POLL_HANGUP,
  NET_POLL_RDHUP,
  NET_POLL_READABLE,
  NET_POLL_WRITABLE,
  NET_SHUT_RD,
  NET_SHUT_WR,
} from "../browser/net/socket-lane-layout.js"
import { ContinuationFailure } from "../browser/worker/completion.js"
import { ProcessABI } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import {
  changeSignalMask,
  createSignalState,
  requestSignal,
  setSignalDisposition,
  SignalClaim,
  SignalDisposition,
  signalMask,
  SignalMaskHow,
  takeSignalWithInfo,
  type SignalTransport,
} from "../proc/signals.js"
import { outcomeWord } from "../proc/outcome.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { createEpollState, EpollRegistry, type EpollCaller } from "../vfs/kernel/epoll.js"
import { createEventfdState, eventfdTryRead, eventfdTryWrite } from "../vfs/kernel/eventfd.js"
import { CanonicalOfd, OfdResourceKind, ProcessFdTable } from "../vfs/kernel/ofd.js"
import { DeviceEndpoint, PipeDirection, SlotKind } from "../core/slot-kind.js"
import { attachPipeEndpoint, PipeController } from "../proc/pipes.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { decodeOwnerRequest, encodeOwnerRequest } from "../proc/owner/request-codec.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { joinSpawnResources, splitSpawnResources } from "../proc/owner/attachment.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { VfsEngine } from "../vfs/engine.js"
import {
  readSocketEpollSlot,
  SOCKET_EPOLL_SLAB_BYTES,
  SOCKET_EPOLL_SLAB_SLOTS,
  writeSocketEpollSlot,
  type SocketEpollWakeEntry,
} from "../vfs/kernel/socket-epoll-slab.js"
import { LANE_PAYLOAD_BYTES, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { createSignalfdState, updateSignalfdMask } from "../vfs/kernel/signalfd.js"
import { dispatchEventOp, type EventOpsHost } from "../vfs/transport/kernel-ops-events.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import { PipeRingRelay } from "../vfs/worker/pipe-ring-relay.js"
import { SocketEpollEventType } from "../vfs/worker/protocol.js"
import { SocketEpollPageBridge } from "../vfs/worker/socket-epoll-bridge.js"
import { sendTo, udp, v4 } from "./datagram-table.js"
import {
  awaitWord,
  DONE,
  GO,
  keep,
  loaded,
  MAIN_COUNT,
  MAIN_FD,
  SECOND_FD,
  set,
  settle,
  SiblingGuests,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { TestVfs } from "./vfs-test-fs.js"

/** Cells in the no-op slot table a bare `ProcessFdTable` mirrors its descriptors into. */
const FAKE_SLOT_CAPACITY = 64

const cleanups: (() => void | Promise<void>)[] = []
useGlobalWorkerRestore(afterEach)
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

const MAIN_CALLER = (pid = 10): EpollCaller => ({
  contextKey: 1,
  pid,
  isMainClaim: true,
})

const SECONDARY_CALLER = (pid = 10): EpollCaller => ({
  contextKey: 1,
  pid,
  isMainClaim: false,
})

function expectErrno(fn: () => unknown, errno: number): void {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(VfsErrnoError)
  expect(Number((caught as VfsErrnoError).errno)).toBe(errno)
}

async function expectAsyncErrno(fn: () => Promise<unknown>, errno: number): Promise<void> {
  let caught: unknown
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(VfsErrnoError)
  expect(Number((caught as VfsErrnoError).errno)).toBe(errno)
}

function makeEpollOfd(registry: EpollRegistry): CanonicalOfd {
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.EPOLL, state: createEpollState(0) })
  registry.bindEpollOfd(ofd)
  return ofd
}

function makeEventfdOfd(
  registry: EpollRegistry,
  initial = 0,
  flags = 0,
): { readonly ofd: CanonicalOfd; readonly state: ReturnType<typeof createEventfdState> } {
  let ofd!: CanonicalOfd
  const state = createEventfdState(initial, flags)
  state.onNotify = () => {
    registry.notifyOfd(ofd, PollEvent.POLLIN | PollEvent.POLLOUT)
  }
  ofd = new CanonicalOfd({ kind: OfdResourceKind.EVENTFD, state })
  return { ofd, state }
}

function makeSocketOfd(endpointId: number): CanonicalOfd {
  return new CanonicalOfd({
    kind: OfdResourceKind.SOCKET_END,
    endpointId,
    datagram: false,
  })
}

function makeMockSocketStream(readiness: () => Readiness): Stream {
  return {
    kind: NodeKinds.SOCKET,
    read: () => 0,
    write: () => 0,
    tryRead: () => 0,
    tryWrite: () => 0,
    readiness,
  }
}

describe("Slice S3: POLLRDHUP end-to-end", () => {
  test("KernelSocketEndpoint.readiness() sets rdhup only on connected stream recv-shut, never on datagram/listener/connecting", async () => {
    const ns = await NetNamespace.create()
    const table = new KernelSocketTable(ns)
    try {
      // Unconnected fresh stream: rdhup is false.
      const stream = table.createSocket(
        NetDomain.INET4,
        NetType.STREAM,
        NetProtocol.DEFAULT,
      ) as KernelSocketEndpoint
      expect(stream.readiness().rdhup).toBe(false)

      // Listener: rdhup stays false.
      const listener = table.createSocket(
        NetDomain.INET4,
        NetType.STREAM,
        NetProtocol.DEFAULT,
      ) as KernelSocketEndpoint
      expect(
        table.bindTcp(listener, { domain: NetDomain.INET4, address: "127.0.0.1", port: 0 }),
      ).toBe(0)
      expect(table.listen(listener, 16)).toBe(0)
      expect(listener.readiness().rdhup).toBe(false)

      // Connected Unix stream pair with buffered bytes BEFORE FIN: readable=true, writable=true, rdhup=false.
      const [a, b] = table.createSocketPair(
        NetDomain.UNIX,
        NetType.STREAM,
        NetProtocol.DEFAULT,
      ) as readonly [KernelSocketEndpoint, KernelSocketEndpoint]
      const written = b.writeBytes(new Uint8Array([1, 2, 3]))
      expect(written.kind).toBe("sent")
      expect("count" in written && written.count).toBe(3)
      const beforeFin = a.readiness()
      expect(beforeFin.readable).toBe(true)
      expect(beforeFin.writable).toBe(true)
      expect(beforeFin.rdhup).toBe(false)

      // Peer FIN (b shutdown SHUT_WR): readable=true, writable=true, rdhup=true, hangup=false.
      expect(b.shutdown(NET_SHUT_WR)).toBe(0)
      const afterFin = a.readiness()
      expect(afterFin.readable).toBe(true)
      expect(afterFin.writable).toBe(true)
      expect(afterFin.rdhup).toBe(true)
      expect(afterFin.hangup).toBe(false)

      // Local shutdown(SHUT_RD) sets rdhup=true and wakes slab immediately with no later packet.
      const slab = new SharedArrayBuffer(SOCKET_EPOLL_SLAB_BYTES)
      const words = new Int32Array(slab)
      const wakes: SocketEpollWakeEntry[] = []
      b.attachEpollSlot(7, words, (slotIndex, mask) => wakes.push({ slotIndex, mask }))
      expect(readSocketEpollSlot(words, 7).mask & PollEvent.POLLRDHUP).toBe(0)
      expect(b.shutdown(NET_SHUT_RD)).toBe(0)
      expect(b.readiness().rdhup).toBe(true)
      const snap = readSocketEpollSlot(words, 7)
      expect((snap.mask & PollEvent.POLLRDHUP) !== 0).toBe(true)
      expect(wakes.length).toBeGreaterThan(0)
      expect(wakes[wakes.length - 1]!.slotIndex).toBe(7)
      expect((wakes[wakes.length - 1]!.mask & PollEvent.POLLRDHUP) !== 0).toBe(true)
      b.detachEpollSlot(7)

      // Datagram socket: rdhup is always false.
      const dgram = table.createSocket(
        NetDomain.INET4,
        NetType.DGRAM,
        NetProtocol.DEFAULT,
      ) as KernelSocketEndpoint
      expect(dgram.readiness().rdhup).toBe(false)
    } finally {
      table.dispose()
      ns.dispose()
    }
  })

  test("Wasi.poll_oneoff encodes EVENTRWFLAGS_RDHUP (bit 14) and accepts EVENTTYPE_FD_RDHUP (tag 4)", () => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    let pollMask = PollEvent.POLLIN | PollEvent.POLLOUT
    const stream = makeMockSocketStream(() => ({
      readable: (pollMask & PollEvent.POLLIN) !== 0,
      writable: (pollMask & PollEvent.POLLOUT) !== 0,
      hangup: (pollMask & PollEvent.POLLHUP) !== 0,
      nbytes: (pollMask & PollEvent.POLLIN) !== 0 ? 4 : 0,
      poll: pollMask,
    }))
    const wasi = new Wasi({
      fs: new TestVfs(),
      preopens: {},
      args: [],
      env: {},
      stdout() {},
      stderr() {},
      sleep() {},
    })
    const fd = wasi.descriptors.add(new OpenDescription(stream), {
      rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE,
      rightsInheriting: 0n,
    })
    wasi.bindMemory(memory)
    const dv = new DataView(memory.buffer)
    const pollOneoff = (
      wasi as unknown as {
        functions(): {
          poll_oneoff: (
            inPtr: number,
            outPtr: number,
            nsubscriptions: number,
            neventsPtr: number,
          ) => number
        }
      }
    ).functions().poll_oneoff

    const writeSub = (offset: number, userdata: bigint, tag: number, subFd: number) => {
      dv.setBigUint64(offset, userdata, true)
      dv.setUint8(offset + 8, tag)
      dv.setUint32(offset + 16, subFd, true)
    }

    // 1. POLLRDHUP-only (tag 4) with unread bytes BEFORE peer FIN: must NOT fire on timeout 0!
    // Add clock subscription (0ns) + FD_RDHUP subscription.
    dv.setBigUint64(0, 100n, true)
    dv.setUint8(8, 0) // EVENTTYPE_CLOCK
    dv.setUint32(16, CLOCK_MONOTONIC, true)
    dv.setBigUint64(24, 0n, true)
    dv.setBigUint64(32, 0n, true)
    dv.setUint16(40, 0, true)
    writeSub(48, 200n, EVENTTYPE_FD_RDHUP, fd)
    expect(pollOneoff(0, 256, 2, 512)).toBe(0)
    expect(dv.getUint32(512, true)).toBe(1)
    expect(dv.getBigUint64(256, true)).toBe(100n) // only the clock fired, NOT FD_RDHUP

    // 2. Peer FIN arrives -> POLLIN | POLLOUT | POLLRDHUP!
    pollMask = PollEvent.POLLIN | PollEvent.POLLOUT | PollEvent.POLLRDHUP
    // Single FD_RDHUP subscription fires with bit 14 (0x4000) + REVENTS (0x8000) + IN + OUT!
    writeSub(0, 300n, EVENTTYPE_FD_RDHUP, fd)
    expect(pollOneoff(0, 256, 1, 512)).toBe(0)
    expect(dv.getUint32(512, true)).toBe(1)
    expect(dv.getBigUint64(256, true)).toBe(300n)
    expect(dv.getUint8(256 + 10)).toBe(EVENTTYPE_FD_RDHUP)
    const rwFlags = dv.getUint16(256 + 24, true)
    expect(rwFlags & EVENTRWFLAGS_REVENTS).toBe(EVENTRWFLAGS_REVENTS)
    expect(rwFlags & EVENTRWFLAGS_RDHUP).toBe(EVENTRWFLAGS_RDHUP)
    expect(rwFlags).toBe(pollEventFlags(false, pollMask))

    // 3. Reusing EVENTTYPE_FD_READ (tag 1) ALSO carries EVENTRWFLAGS_RDHUP in bit 14 without shifting.
    writeSub(0, 400n, EVENTTYPE_FD_READ, fd)
    writeSub(48, 401n, EVENTTYPE_FD_WRITE, fd)
    expect(pollOneoff(0, 256, 2, 512)).toBe(0)
    expect(dv.getUint32(512, true)).toBe(2)
    expect(dv.getUint16(256 + 24, true) & EVENTRWFLAGS_RDHUP).toBe(EVENTRWFLAGS_RDHUP)
    expect(dv.getUint16(256 + 32 + 24, true) & EVENTRWFLAGS_RDHUP).toBe(EVENTRWFLAGS_RDHUP)

    // 4. EVENTTYPE_FD_STATE (tag 3) does NOT fire on POLLRDHUP alone (only ERR/HUP/NVAL).
    pollMask = PollEvent.POLLRDHUP
    dv.setBigUint64(0, 500n, true)
    dv.setUint8(8, 0)
    dv.setUint32(16, CLOCK_MONOTONIC, true)
    dv.setBigUint64(24, 0n, true)
    dv.setBigUint64(32, 0n, true)
    dv.setUint16(40, 0, true)
    writeSub(48, 501n, EVENTTYPE_FD_STATE, fd)
    expect(pollOneoff(0, 256, 2, 512)).toBe(0)
    expect(dv.getUint32(512, true)).toBe(1)
    expect(dv.getBigUint64(256, true)).toBe(500n)

    // Verify NET_POLL_RDHUP bit is distinct from READABLE/WRITABLE/ERROR/HANGUP.
    expect(
      NET_POLL_RDHUP & (NET_POLL_READABLE | NET_POLL_WRITABLE | NET_POLL_ERROR | NET_POLL_HANGUP),
    ).toBe(0)
  })
})

describe("Slice S3: EpollRegistry validation, nesting, caps, and semantics", () => {
  test("epoll_ctl enforces exact validation order: EPERM -> EINVAL -> EPOLLEXCLUSIVE -> EEXIST before ENOSPC -> ENOENT -> ELOOP", async () => {
    const registry = new EpollRegistry()
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const epOfd = makeEpollOfd(registry)
    const { ofd: efdOfd } = makeEventfdOfd(registry, 1)
    const fileOfd = new CanonicalOfd({
      kind: OfdResourceKind.VFS,
      file: {} as never,
    })
    const nullOfd = new CanonicalOfd({
      kind: OfdResourceKind.DEVICE,
      deviceKind: DeviceEndpoint.NULL,
      unit: 0,
    })
    const syntheticOfd = new CanonicalOfd({
      kind: OfdResourceKind.DEVICE,
      deviceKind: DeviceEndpoint.SYNTHETIC_FILE,
      unit: 0,
    })

    // Step 3: EPERM on non-pollable targets (even when epOfd === targetOfd or epOfd is not epoll!).
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: fileOfd,
          targetOfd: fileOfd,
          targetFd: 3,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EPERM,
    )
    for (const nonPollable of [fileOfd, nullOfd, syntheticOfd]) {
      await expectAsyncErrno(
        () =>
          registry.ctl({
            epOfd,
            targetOfd: nonPollable,
            targetFd: 4,
            op: EpollCtlOp.ADD,
            rawEvents: EpollEventFlag.EPOLLIN,
            data: 1n,
            caller: MAIN_CALLER(),
            fds,
          }),
        Errno.EPERM,
      )
    }

    // Step 4: self-add or non-epoll epfd -> EINVAL.
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: epOfd,
          targetFd: 5,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EINVAL,
    )
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: efdOfd,
          targetOfd: epOfd,
          targetFd: 5,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EINVAL,
    )

    // Step 5: invalid op -> EINVAL.
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: efdOfd,
          targetFd: 6,
          op: 99,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EINVAL,
    )

    // Step 6: EPOLLEXCLUSIVE rules.
    const childEp = makeEpollOfd(registry)
    // Disallowed on nested epoll.
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: childEp,
          targetFd: 7,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLEXCLUSIVE,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EINVAL,
    )
    // Disallowed with EPOLLONESHOT.
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: efdOfd,
          targetFd: 6,
          op: EpollCtlOp.ADD,
          rawEvents:
            EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLEXCLUSIVE | EpollEventFlag.EPOLLONESHOT,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EINVAL,
    )
    // Valid EPOLLEXCLUSIVE ADD, then MOD of existing EPOLLEXCLUSIVE -> EINVAL.
    await registry.ctl({
      epOfd,
      targetOfd: efdOfd,
      targetFd: 6,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLEXCLUSIVE,
      data: 66n,
      caller: MAIN_CALLER(),
      fds,
    })
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: efdOfd,
          targetFd: 6,
          op: EpollCtlOp.MOD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 66n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EINVAL,
    )
    // Duplicate ADD -> EEXIST.
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: efdOfd,
          targetFd: 6,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 66n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EEXIST,
    )
    // Absent DEL/MOD -> ENOENT.
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: efdOfd,
          targetFd: 99,
          op: EpollCtlOp.DEL,
          rawEvents: 0,
          data: 0n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.ENOENT,
    )
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd,
          targetOfd: efdOfd,
          targetFd: 99,
          op: EpollCtlOp.MOD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 0n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.ENOENT,
    )
    registry.releaseOfd(epOfd)
    registry.releaseOfd(childEp)
  })

  test("64-alias 5-level nested epoll chain & diamond, ELOOP at depth > 4 & cycle, 4096-item single-payload reply + EEXIST before ENOSPC", async () => {
    const registry = new EpollRegistry()
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    // 5 nested epoll instances (4 edges: ep0 -> ep1 -> ep2 -> ep3 -> ep4 -> leaf).
    const chain = Array.from({ length: 5 }, () => makeEpollOfd(registry))
    const extra = makeEpollOfd(registry)
    const { ofd: leaf, state: leafState } = makeEventfdOfd(registry, 0)

    // Wire 64 aliases at each level of the 5-level diamond to verify O(|V|+|E|) memoization.
    for (let level = 0; level < 4; level++) {
      for (let alias = 0; alias < 64; alias++) {
        await registry.ctl({
          epOfd: chain[level]!,
          targetOfd: chain[level + 1]!,
          targetFd: 100 + alias,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: BigInt(level * 100 + alias),
          caller: MAIN_CALLER(),
          fds,
        })
      }
    }
    await registry.ctl({
      epOfd: chain[4]!,
      targetOfd: leaf,
      targetFd: 10,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 777n,
      caller: MAIN_CALLER(),
      fds,
    })

    // Depth 6 (5 edges: extra -> chain[0] -> ... -> chain[4]) -> ELOOP!
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: extra,
          targetOfd: chain[0]!,
          targetFd: 20,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.ELOOP,
    )
    // Cycle (chain[4] -> chain[0]) -> ELOOP!
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: chain[4]!,
          targetOfd: chain[0]!,
          targetFd: 21,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 1n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.ELOOP,
    )

    // Idle diamond evaluates cleanly to 0 ready events.
    const rootState = (
      chain[0]!.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    expect(registry.evaluate(rootState, MAIN_CALLER(), 64, true).events.length).toBe(0)

    // Write to leaf -> all 64 aliases at top level become ready in O(|V|+|E|) time!
    eventfdTryWrite(leafState, 1n)
    const readyTop = registry.evaluate(rootState, MAIN_CALLER(), 64, true)
    expect(readyTop.events.length).toBe(64)

    for (const ep of chain) registry.releaseOfd(ep)
    registry.releaseOfd(extra)

    // Full 4,096-item single-payload reply + ready item #4096 + EEXIST checked BEFORE ENOSPC + large valid maxevents.
    const fullEp = makeEpollOfd(registry)
    const fullEpState = (
      fullEp.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    const { ofd: readyLeaf } = makeEventfdOfd(registry, 1)
    for (let i = 0; i < EPOLL_MAX_ITEMS_PER_INSTANCE; i++) {
      await registry.ctl({
        epOfd: fullEp,
        targetOfd: readyLeaf,
        targetFd: i,
        op: EpollCtlOp.ADD,
        rawEvents: EpollEventFlag.EPOLLIN,
        data: BigInt(i),
        caller: MAIN_CALLER(),
        fds,
      })
    }
    // Duplicate fd 0 at full capacity -> EEXIST (NOT ENOSPC)!
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: fullEp,
          targetOfd: readyLeaf,
          targetFd: 0,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 0n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.EEXIST,
    )
    // Distinct fd 4096 at full capacity -> ENOSPC!
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: fullEp,
          targetOfd: readyLeaf,
          targetFd: EPOLL_MAX_ITEMS_PER_INSTANCE,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 4096n,
          caller: MAIN_CALLER(),
          fds,
        }),
      Errno.ENOSPC,
    )
    // Single-payload reply holds all 4,096 × 16 B = 65,536 B === LANE_PAYLOAD_BYTES!
    const payload = new Uint8Array(LANE_PAYLOAD_BYTES)
    const all4096 = registry.evaluate(
      fullEpState,
      MAIN_CALLER(),
      EPOLL_MAX_ITEMS_PER_INSTANCE,
      true,
      payload,
    )
    expect(all4096.events.length).toBe(EPOLL_MAX_ITEMS_PER_INSTANCE)
    expect(all4096.payloadBytes).toBe(LANE_PAYLOAD_BYTES)
    expect(all4096.events[4095]!.data).toBe(4095n)
    const dv = new DataView(payload.buffer)
    expect(dv.getBigUint64(4095 * EPOLL_EVENT_BYTES + 8, true)).toBe(4095n)

    // Large valid maxevents with 1 ready item succeeds cleanly; invalid maxevents -> EINVAL.
    const oneEp = makeEpollOfd(registry)
    const oneEpState = (
      oneEp.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    await registry.ctl({
      epOfd: oneEp,
      targetOfd: readyLeaf,
      targetFd: 7,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 77n,
      caller: MAIN_CALLER(),
      fds,
    })
    const largeMax = registry.evaluate(oneEpState, MAIN_CALLER(), 1_000_000, true, payload)
    expect(largeMax.events.length).toBe(1)
    expect(largeMax.events[0]!.data).toBe(77n)
    expectErrno(() => registry.evaluate(oneEpState, MAIN_CALLER(), 0, true), Errno.EINVAL)
    expectErrno(
      () => registry.evaluate(oneEpState, MAIN_CALLER(), EPOLL_MAX_VALID_EVENTS + 1, true),
      Errno.EINVAL,
    )

    registry.releaseOfd(fullEp)
    registry.releaseOfd(oneEp)
  })

  test("EFD_SEMAPHORE count-2 read(1) does NOT retrigger EPOLLIN|EPOLLET; LT+ET round-robin fairness; disabled EPOLLONESHOT skips implicit ERR|HUP", async () => {
    const registry = new EpollRegistry()
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const epOfd = makeEpollOfd(registry)
    const epState = (
      epOfd.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state

    // 1. EFD_SEMAPHORE count-2 read(1) bumps outSeq ONLY, NOT inSeq -> no spurious EPOLLIN|EPOLLET.
    const { ofd: semOfd, state: semState } = makeEventfdOfd(registry, 2, EventfdFlag.SEMAPHORE)
    await registry.ctl({
      epOfd,
      targetOfd: semOfd,
      targetFd: 3,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 30n,
      caller: MAIN_CALLER(),
      fds,
    })
    expect(registry.evaluate(epState, MAIN_CALLER(), 4, true).events.length).toBe(1)
    // Read 1 from semaphore (count 2 -> 1): still readable, outSeq bumped, inSeq UNCHANGED!
    expect(eventfdTryRead(semState)).toBe(1n)
    expect(registry.evaluate(epState, MAIN_CALLER(), 4, true).events.length).toBe(0)
    // New write bumps inSeq -> triggers EPOLLIN|EPOLLET again.
    eventfdTryWrite(semState, 1n)
    expect(registry.evaluate(epState, MAIN_CALLER(), 4, true).events.length).toBe(1)
    registry.releaseOfd(epOfd)

    // 2. LT + ET maxevents=1 round-robin fairness (collect-then-rotate).
    const fairEp = makeEpollOfd(registry)
    const fairState = (
      fairEp.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    const { ofd: ltA } = makeEventfdOfd(registry, 1)
    const { ofd: ltB } = makeEventfdOfd(registry, 1)
    const { ofd: etC } = makeEventfdOfd(registry, 1)
    await registry.ctl({
      epOfd: fairEp,
      targetOfd: ltA,
      targetFd: 1,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 1n,
      caller: MAIN_CALLER(),
      fds,
    })
    await registry.ctl({
      epOfd: fairEp,
      targetOfd: ltB,
      targetFd: 2,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 2n,
      caller: MAIN_CALLER(),
      fds,
    })
    await registry.ctl({
      epOfd: fairEp,
      targetOfd: etC,
      targetFd: 3,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 3n,
      caller: MAIN_CALLER(),
      fds,
    })
    const seq: bigint[] = []
    for (let i = 0; i < 5; i++) {
      const r = registry.evaluate(fairState, MAIN_CALLER(), 1, true)
      expect(r.events.length).toBe(1)
      seq.push(r.events[0]!.data)
    }
    // Round-robin: 1 -> 2 -> 3 (ET consumed) -> 1 -> 2!
    expect(seq).toEqual([1n, 2n, 3n, 1n, 2n])
    registry.releaseOfd(fairEp)

    // 3. Disabled EPOLLONESHOT skips even implicit EPOLLERR|EPOLLHUP until MOD re-arms it!
    const slab = new SharedArrayBuffer(SOCKET_EPOLL_SLAB_BYTES)
    const slabWords = new Int32Array(slab)
    let assignedSlot = -1
    const oneShotReg = new EpollRegistry({
      watchSocket: async (_endpointId, slotIndex) => {
        assignedSlot = slotIndex
        return { slab }
      },
      unwatchSocket: async () => {},
    })
    const osEp = makeEpollOfd(oneShotReg)
    const osState = (
      osEp.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    const sockOfd = makeSocketOfd(42)
    await oneShotReg.ctl({
      epOfd: osEp,
      targetOfd: sockOfd,
      targetFd: 8,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 88n,
      caller: MAIN_CALLER(),
      fds,
    })
    const slot = assignedSlot
    expect(slot).toBeGreaterThanOrEqual(0)
    writeSocketEpollSlot(slabWords, slot, PollEvent.POLLIN, 1, 0, 0)
    // Non-consuming poll(epfd) reports POLLIN without disabling ONESHOT!
    expect(oneShotReg.evaluate(osState, MAIN_CALLER(), 1, false).events.length).toBe(1)
    // Consuming evaluate fires once and disables ONESHOT.
    const first = oneShotReg.evaluate(osState, MAIN_CALLER(), 4, true)
    expect(first.events.length).toBe(1)
    expect(Array.from(osState.items.values())[0]!.events & ~EP_PRIVATE_BITS).toBe(0)
    // Now socket hits POLLERR | POLLHUP: disabled ONESHOT MUST skip even implicit ERR|HUP!
    writeSocketEpollSlot(slabWords, slot, PollEvent.POLLERR | PollEvent.POLLHUP, 1, 0, 1)
    expect(oneShotReg.evaluate(osState, MAIN_CALLER(), 4, true).events.length).toBe(0)
    expect(oneShotReg.evaluate(osState, MAIN_CALLER(), 1, false).events.length).toBe(0)
    // Re-arm via MOD -> immediately observes POLLERR | POLLHUP!
    await oneShotReg.ctl({
      epOfd: osEp,
      targetOfd: sockOfd,
      targetFd: 8,
      op: EpollCtlOp.MOD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 88n,
      caller: MAIN_CALLER(),
      fds,
    })
    const rearmed = oneShotReg.evaluate(osState, MAIN_CALLER(), 4, true)
    expect(rearmed.events.length).toBe(1)
    expect(rearmed.events[0]!.events & (EpollEventFlag.EPOLLERR | EpollEventFlag.EPOLLHUP)).toBe(
      EpollEventFlag.EPOLLERR | EpollEventFlag.EPOLLHUP,
    )
    oneShotReg.releaseOfd(osEp)
  })

  test("signalfd in epoll: unrelated signal B does not advance A-only edge; child-only pending never fires parent watch; dual registrants independent; secondary pthread excluded", async () => {
    const pendingByPid = new Map<number, bigint>()
    const watchedPids = new Map<number, boolean>()
    const registry = new EpollRegistry({
      readPendingSignals: (pid) => pendingByPid.get(pid) ?? 0n,
      watchSignal: (pid, watching) => {
        watchedPids.set(pid, watching)
      },
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const parentEp = makeEpollOfd(registry)
    const parentEpState = (
      parentEp.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    const outerEp = makeEpollOfd(registry)
    const outerEpState = (
      outerEp.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state

    const USR1 = 1n << BigInt(Signal.SIGUSR1 - 1)
    const USR2 = 1n << BigInt(Signal.SIGUSR2 - 1)
    const sfdState = createSignalfdState(USR1)
    const sfdOfd = new CanonicalOfd({ kind: OfdResourceKind.SIGNALFD, state: sfdState })

    // Parent (pid 10) registers signalfd(USR1) into parentEp, and outerEp watches parentEp with EPOLLET.
    await registry.ctl({
      epOfd: parentEp,
      targetOfd: sfdOfd,
      targetFd: 5,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 50n,
      caller: MAIN_CALLER(10),
      fds,
    })
    expect(watchedPids.get(10)).toBe(true)
    await registry.ctl({
      epOfd: outerEp,
      targetOfd: parentEp,
      targetFd: 6,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 60n,
      caller: MAIN_CALLER(10),
      fds,
    })

    // 1. Child-only pending USR1 (pid 20) does NOT fire parent-installed watch (pid 10), even at timeout=0!
    pendingByPid.set(20, USR1)
    expect(registry.evaluate(parentEpState, MAIN_CALLER(20), 4, true).events.length).toBe(0)
    expect(registry.evaluate(parentEpState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    // 2. Parent receives USR1 -> fires outerEp once, then consumes outerEp edge.
    pendingByPid.set(10, USR1)
    registry.notifySignalPublished(10, Signal.SIGUSR1)
    expect(registry.evaluate(outerEpState, MAIN_CALLER(10), 4, true).events.length).toBe(1)
    expect(registry.evaluate(outerEpState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    // 3. Unrelated signal B (SIGUSR2) on pid 10 MUST NOT advance A-only signalfd edge or outerEp!
    pendingByPid.set(10, USR1 | USR2)
    registry.notifySignalPublished(10, Signal.SIGUSR2)
    expect(registry.evaluate(outerEpState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    // 4. Two registrants (pid 10 and pid 20) sharing ONE signalfd OFD track registeredQueued/matchedSignalSeq independently!
    const epTwo = makeEpollOfd(registry)
    const epTwoState = (
      epTwo.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    pendingByPid.set(10, 0n)
    pendingByPid.set(20, USR1)
    await registry.ctl({
      epOfd: epTwo,
      targetOfd: sfdOfd,
      targetFd: 9,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 90n,
      caller: MAIN_CALLER(20),
      fds,
    })
    // Secondary pthread of pid 20 waiting FIRST neither sees readiness nor consumes EPOLLONESHOT!
    expect(registry.evaluate(epTwoState, SECONDARY_CALLER(20), 4, true).events.length).toBe(0)
    // Main thread of pid 20 THEN sees readiness and consumes ONESHOT!
    const mainRes = registry.evaluate(epTwoState, MAIN_CALLER(20), 4, true)
    expect(mainRes.events.length).toBe(1)
    expect(mainRes.events[0]!.data).toBe(90n)
    // Meanwhile pid 10's watch was NOT fired by pid 20's signal!
    expect(registry.evaluate(parentEpState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    registry.releaseOfd(outerEp)
    registry.releaseOfd(parentEp)
    registry.releaseOfd(epTwo)
    await Promise.resolve()
    await Promise.resolve()
    expect(watchedPids.get(10)).toBe(false)
    expect(watchedPids.get(20)).toBe(false)
  })
})

describe("Slice S3: SocketEpollPageBridge, watchTransitionChain & 0 per-wait socket RPCs", () => {
  test("serializes concurrent ADD/DEL/re-ADD per socket OFD; recycles slot only after unwatch ack; 1 ready among 256 idle sockets does 0 per-wait socket RPCs", async () => {
    const slab = new SharedArrayBuffer(SOCKET_EPOLL_SLAB_BYTES)
    const slabWords = new Int32Array(slab)
    const trace: string[] = []
    let releaseUnwatch: (() => void) | undefined
    let watchRpcCount = 0
    const watchedSlotByEndpoint = new Map<number, number>()

    const registry = new EpollRegistry({
      watchSocket: async (endpointId, slotIndex) => {
        watchRpcCount++
        watchedSlotByEndpoint.set(endpointId, slotIndex)
        trace.push(`watch:${endpointId}:${slotIndex}`)
        return { slab }
      },
      unwatchSocket: async (endpointId, slotIndex) => {
        trace.push(`unwatch-start:${endpointId}:${slotIndex}`)
        await new Promise<void>((resolve) => {
          releaseUnwatch = resolve
        })
        trace.push(`unwatch-done:${endpointId}:${slotIndex}`)
      },
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const epOfd = makeEpollOfd(registry)
    const sockOfd = makeSocketOfd(101)

    // 1. ADD (0 -> 1) allocates slot and watches.
    await registry.ctl({
      epOfd,
      targetOfd: sockOfd,
      targetFd: 10,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 10n,
      caller: MAIN_CALLER(),
      fds,
    })
    const firstSlot = watchedSlotByEndpoint.get(101)!
    expect(registry.activeSocketSlotCount).toBe(1)

    // 2. DEL (1 -> 0) starts delayed unwatchSocket, followed IMMEDIATELY by re-ADD!
    await registry.ctl({
      epOfd,
      targetOfd: sockOfd,
      targetFd: 10,
      op: EpollCtlOp.DEL,
      rawEvents: 0,
      data: 0n,
      caller: MAIN_CALLER(),
      fds,
    })
    // While unwatchSocket is still in flight, slot is NOT recycled yet!
    expect(registry.activeSocketSlotCount).toBe(1)
    const reAddPromise = registry.ctl({
      epOfd,
      targetOfd: sockOfd,
      targetFd: 10,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 11n,
      caller: MAIN_CALLER(),
      fds,
    })
    // Wait a microtask to prove re-ADD waits behind unwatchSocket on the per-OFD chain.
    await Promise.resolve()
    expect(trace.filter((t) => t.startsWith("watch:101")).length).toBe(1)

    // Complete unwatch -> slot recycled, then replacement watch runs AFTER unwatch-done!
    releaseUnwatch!()
    await reAddPromise
    expect(trace[0]).toBe(`watch:101:${firstSlot}`)
    expect(trace[1]).toBe(`unwatch-start:101:${firstSlot}`)
    expect(trace[2]).toBe(`unwatch-done:101:${firstSlot}`)
    expect(trace[3]!.startsWith("watch:101:")).toBe(true)

    // 3. 1 ready socket among 256 idle watched sockets: ZERO per-wait socket RPCs!
    const ep256 = makeEpollOfd(registry)
    const ep256State = (
      ep256.resource as {
        kind: typeof OfdResourceKind.EPOLL
        state: ReturnType<typeof createEpollState>
      }
    ).state
    const slots: number[] = []
    for (let i = 0; i < 256; i++) {
      const s = makeSocketOfd(1000 + i)
      await registry.ctl({
        epOfd: ep256,
        targetOfd: s,
        targetFd: 20 + i,
        op: EpollCtlOp.ADD,
        rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLRDHUP,
        data: BigInt(1000 + i),
        caller: MAIN_CALLER(),
        fds,
      })
      slots.push(watchedSlotByEndpoint.get(1000 + i)!)
    }
    const rpcsBeforeWait = watchRpcCount
    writeSocketEpollSlot(slabWords, slots[199]!, PollEvent.POLLIN | PollEvent.POLLRDHUP, 1, 0, 0)
    const res256 = registry.evaluate(ep256State, MAIN_CALLER(), 16, true)
    expect(res256.events.length).toBe(1)
    expect(res256.events[0]!.data).toBe(1199n)
    expect((res256.events[0]!.events & EpollEventFlag.EPOLLRDHUP) !== 0).toBe(true)
    expect(watchRpcCount).toBe(rpcsBeforeWait) // ZERO socket RPCs during wait!

    // Clean up (resolve delayed unwatches automatically).
    registry.releaseOfd(epOfd)
    registry.releaseOfd(ep256)
  })

  test("SocketEpollPageBridge: lazy 96 KiB reservation, ENOMEM budget refusal + rollback, unproven-stop accounting, and final disposal", async () => {
    // 1. Budget too small for 96 KiB -> ENOMEM refusal with zero leaked reservations.
    const tinyPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(32_768),
      counts: { fixedBuffer: true, privateMemory: true, sharedMemory: true },
    })
    const tinyLedger = new SharedMemoryLedger(tinyPlatform)
    const tinyBudget = tinyLedger.openRuntime(tinyPlatform)
    const deniedBridge = new SocketEpollPageBridge({
      reservations: tinyBudget,
      deliverWakes: async () => {},
    })
    deniedBridge.setRouter({
      watchSocketEpoll: () => {},
      unwatchSocketEpoll: () => {},
    })
    await expectAsyncErrno(() => deniedBridge.watchSocketEpoll(1, 0, true), Errno.ENOMEM)
    expect(tinyLedger.snapshot().reservedBytes).toBe(0)
    deniedBridge.dispose()

    // 2. Sufficient budget: lazy allocation ONLY on first watch, unproven-stop keeps charge, kernel-stop + dispose releases!
    const okPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(256_000),
      counts: { fixedBuffer: true, privateMemory: true, sharedMemory: true },
    })
    const ledger = new SharedMemoryLedger(okPlatform)
    const reservations = ledger.openRuntime(okPlatform)
    const wakes: SocketEpollWakeEntry[][] = []
    const bridge = new SocketEpollPageBridge({
      reservations,
      exposeOnDelivery: false,
      deliverWakes: async (entries) => {
        wakes.push(entries.slice())
      },
    })
    let routerWake: ((slot: number, mask: number) => void) | undefined
    bridge.setRouter({
      watchSocketEpoll: (_id, _slot, _words, onWake) => {
        routerWake = onWake
      },
      unwatchSocketEpoll: () => {},
    })
    expect(ledger.snapshot().reservedBytes).toBe(0) // Lazy: 0 bytes before first socket epoll watch!

    const res = await bridge.watchSocketEpoll(5, 3, true)
    expect(res.slab?.byteLength).toBe(SOCKET_EPOLL_SLAB_BYTES)
    expect(ledger.snapshot().reservedBytes).toBe(SOCKET_EPOLL_SLAB_BYTES)

    // Invalid slot index -> ENOSPC.
    await expectAsyncErrno(
      () => bridge.watchSocketEpoll(6, SOCKET_EPOLL_SLAB_SLOTS, false),
      Errno.ENOSPC,
    )

    // Coalesced wakes: duplicate wakes on same slot merge mask before delivery.
    routerWake!(3, PollEvent.POLLIN)
    routerWake!(3, PollEvent.POLLRDHUP)
    await Promise.resolve()
    await Promise.resolve()
    expect(wakes.length).toBeGreaterThanOrEqual(1)
    const combinedMask = wakes.flat().reduce((acc, w) => acc | w.mask, 0)
    expect(combinedMask & (PollEvent.POLLIN | PollEvent.POLLRDHUP)).toBe(
      PollEvent.POLLIN | PollEvent.POLLRDHUP,
    )

    // Clean proven stop + dispose releases the 96 KiB charge!
    bridge.dispose()
    bridge.onKernelStopped()
    expect(ledger.snapshot().reservedBytes).toBe(0)

    // Unproven stop keeps the 96 KiB slab permanently accounted as debt.
    const unprovenLedger = new SharedMemoryLedger(okPlatform)
    const unprovenBridge = new SocketEpollPageBridge({
      reservations: unprovenLedger.openRuntime(okPlatform),
      exposeOnDelivery: false,
      deliverWakes: async () => {},
    })
    unprovenBridge.setRouter({ watchSocketEpoll: () => {}, unwatchSocketEpoll: () => {} })
    await unprovenBridge.watchSocketEpoll(9, 1, true)
    expect(unprovenLedger.snapshot().reservedBytes).toBe(SOCKET_EPOLL_SLAB_BYTES)
    unprovenBridge.dispose()
    unprovenBridge.onKernelUnproven()
    expect(unprovenLedger.snapshot().reservedBytes).toBe(SOCKET_EPOLL_SLAB_BYTES)
  })
})

describe("Slice S3: ProcessABI epoll_pwait temporary mask, secondary private mask, siglongjmp, fork landing, and EFAULT", () => {
  function makeEpollAbiHarness(
    options: {
      readonly signalClaim?: SignalClaim
      readonly onWaitPoll?: (watchToken: number) => {
        errno: number
        count: number
        payload: Uint8Array
      }
      readonly onUnwatch?: (token: number) => void
      readonly dispatcher?: SignalDispatcher
      readonly onThreadMask?: (how: number, set?: bigint) => bigint
      readonly onWait?: () => void
      /** A secondary's park-lane hint word, which its signal view carries. */
      readonly threadSignal?: Int32Array
    } = {},
  ) {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const signals: SignalTransport = {
      outcome: outcomeWord(),
      interrupt: new Int32Array(new SharedArrayBuffer(4)),
      requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
      signalState: createSignalState(),
      ...(options.threadSignal ? { threadSignal: options.threadSignal } : {}),
    }
    const wake = new Int32Array(new SharedArrayBuffer(4))
    const park = new Int32Array(new SharedArrayBuffer(4))
    const epollHandle = 1
    const kernelBinding = {
      handle: epollHandle,
      kernelFd: 3,
      snapshot: {
        generation: 1,
        descId: 1n,
        slotIncarnation: 1,
        cloexec: false,
        access: 3,
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE,
        rightsInheriting: 0n,
      },
    }
    const descriptorControl = {
      canBlock: () => true,
      adoptSlot: () => ENOSYS,
      adoptKernelFd: () => {
        throw new Error("unused")
      },
      bindNewHandle: () => kernelBinding,
      dupHandle: () => ENOSYS,
      dupTo: () => ENOSYS,
      setCloexec: () => 0,
      closeSlot: () => 0,
      releaseHandle: () => {},
      inspectHandle: () => kernelBinding,
      readSlot: () => ({
        generation: 1,
        descId: 1n,
        slotIncarnation: 1,
        cloexec: false,
        access: 3,
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE,
        rightsInheriting: 0n,
      }),
      describeGrant: () => ({
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE,
        rightsInheriting: 0n,
        slotIncarnation: 1,
        generation: 1,
        descId: 1n,
        cloexec: false,
        access: 3,
      }),
      slotGeneration: () => 1,
      flagStep: () => undefined,
      slotOccupied: () => false,
      reserveFd: () => 0,
      unreserveFd: () => {},
      narrowGrant: () => ENOSYS,
      describeSlot: () => ENOSYS,
      validateSlot: () => ({ ok: true as const, generation: 1, slotIncarnation: 1 }),
    }
    const descriptors = new DescriptorTable()
    descriptors.attachKernelControl(descriptorControl as never)
    let nextToken = 1
    const threadMask = 0n
    const unwatched: number[] = []

    const fs = new TestVfs()
    const eventsFs = {
      nextWaitToken: () => nextToken++,
      armWatchKick: () => () => {},
      eventNotifyWord: () => undefined,
      eventFdUnwatch: (token: number) => {
        unwatched.push(token)
        options.onUnwatch?.(token)
      },
      eventFdPoll: () => ({ errno: 0, events: 0 }),
      eventfdCreate: () => ENOSYS,
      eventfdRead: () => ({ errno: ENOSYS, value: 0n }),
      eventfdWrite: () => ENOSYS,
      timerfdCreate: () => ENOSYS,
      timerfdSettime: () => ({
        errno: ENOSYS,
        intervalSec: 0n,
        intervalNsec: 0,
        valueSec: 0n,
        valueNsec: 0,
      }),
      timerfdGettime: () => ({
        errno: ENOSYS,
        intervalSec: 0n,
        intervalNsec: 0,
        valueSec: 0n,
        valueNsec: 0,
      }),
      timerfdRead: () => ({ errno: ENOSYS, value: 0n }),
      signalfdOpen: () => ENOSYS,
      signalfdInfo: () => ({ errno: ENOSYS, ofdId: 0n, mask: 0n }),
      epollCreate: () => ({ handle: epollHandle, fd: 3 }),
      epollCtl: () => 0,
      epollWaitPoll: (_epfd: number, _epInc: number, _max: number, watchToken: number) =>
        options.onWaitPoll?.(watchToken) ?? { errno: 0, count: 0, payload: new Uint8Array(0) },
      epollNotifySignal: () => {},
    }
    ;(fs as unknown as { events: typeof eventsFs }).events = eventsFs
    ;(fs as unknown as { descriptorControl: unknown }).descriptorControl = descriptorControl

    const abi = new ProcessABI({
      processIdentity: { pid: 10, parentPid: 1 },
      memory,
      descriptors,
      fs,
      pid: 10,
      signals,
      wake,
      park,
      signalClaim: options.signalClaim ?? SignalClaim.MAIN,
      signalDispatcher: options.dispatcher,
      wait: () => {
        options.onWait?.()
      },
      service: {
        cwd: () => "/",
        waitid: () => null,
        childExited: () => false,
        startStatus: () => 0,
        waitJob: () => null,
        jobEmpty: () => false,
        jobCleanupReady: () => false,
        kill: () => {},
        killJob: () => {},
        jobOf: () => 1,
        defaultSignal: () => {},
        ...(options.onThreadMask
          ? {
              signalMask: (_pid: number, how: number, set?: bigint) =>
                options.onThreadMask!(how, set),
            }
          : {}),
      },
    })
    return { abi, memory, signals, unwatched, getThreadMask: () => threadMask }
  }

  test("epoll_pwait validates pointers BEFORE mask swap, unblocks signal only during wait, and restores mask on normal return", () => {
    const USR1 = 1n << BigInt(Signal.SIGUSR1 - 1)
    let dispatchedMaskDuringHandler: bigint | undefined
    let harness!: ReturnType<typeof makeEpollAbiHarness>
    const dispatcher = new SignalDispatcher({
      signalView: () => harness.abi.signalView,
      checkFatal: () => {},
    })
    dispatcher.bind(() => {
      dispatchedMaskDuringHandler = signalMask(harness.signals.signalState)
      // Consume the pending USR1 as a real guest handler does.
      takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
      return DispatchFlags.RAN
    })
    harness = makeEpollAbiHarness({ dispatcher })
    const dv = new DataView(harness.memory.buffer)

    // Create epoll fd (kernel fd 3).
    const epfd = harness.abi.imports.epoll_create1!(EpollCreateFlag.CLOEXEC)
    expect(epfd).toBeGreaterThanOrEqual(0)

    // Block SIGUSR1, install HANDLED disposition, and queue SIGUSR1.
    setSignalDisposition(
      harness.signals.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
      harness.signals.interrupt,
    )
    changeSignalMask(
      harness.signals.signalState,
      SignalMaskHow.SETMASK,
      USR1,
      harness.signals.interrupt,
    )
    requestSignal(harness.signals, Signal.SIGUSR1, true)
    expect(signalMask(harness.signals.signalState)).toBe(USR1)

    // Invalid pointers MUST return -EFAULT BEFORE swapping mask!
    dv.setBigUint64(64, 0n, true) // tempMask = 0 (unblocks SIGUSR1)
    expect(harness.abi.imports.epoll_pwait!(epfd, 0, 1, -1n as unknown as number, 64, 128)).toBe(
      -EFAULT,
    )
    expect(harness.abi.imports.epoll_pwait!(epfd, 256, 1, -1n as unknown as number, 64, 0)).toBe(
      -EFAULT,
    )
    expect(
      harness.abi.imports.epoll_pwait!(epfd, 65530, 1, -1n as unknown as number, 64, 128),
    ).toBe(-EFAULT)
    expect(
      harness.abi.imports.epoll_pwait!(epfd, 256, 1, -1n as unknown as number, 65532, 128),
    ).toBe(-EFAULT)
    expect(signalMask(harness.signals.signalState)).toBe(USR1)
    expect(dispatchedMaskDuringHandler).toBeUndefined()

    // epoll_ctl EFAULT on null eventPtr for ADD (but DEL ignores null eventPtr).
    expect(harness.abi.imports.epoll_ctl!(epfd, EpollCtlOp.ADD, epfd, 0)).toBe(-EFAULT)

    // Valid epoll_pwait with sigmask=0 unblocks SIGUSR1 ONLY during wait, dispatches under tempMask=0, restores USR1 on return!
    const rc = harness.abi.imports.epoll_pwait!(epfd, 256, 4, -1n as unknown as number, 64, 128)
    expect(rc).toBe(-EINTR)
    expect(dispatchedMaskDuringHandler).toBe(0n)
    expect(signalMask(harness.signals.signalState)).toBe(USR1)
    // The wait looked for events before it took the signal, and released its token.
    expect(harness.unwatched.length).toBe(1)
  })

  test("epoll_pwait returns ready events before a signal its mask lets in, which stays pending", () => {
    const USR1 = 1n << BigInt(Signal.SIGUSR1 - 1)
    let handlerRuns = 0
    let harness!: ReturnType<typeof makeEpollAbiHarness>
    const dispatcher = new SignalDispatcher({
      signalView: () => harness.abi.signalView,
      checkFatal: () => {},
    })
    dispatcher.bind(() => {
      handlerRuns++
      takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
      return DispatchFlags.RAN
    })
    const READY_COUNT = 1
    harness = makeEpollAbiHarness({
      dispatcher,
      onWaitPoll: () => ({ errno: 0, count: READY_COUNT, payload: new Uint8Array(16) }),
    })
    const { signalState, interrupt } = harness.signals
    const epfd = harness.abi.imports.epoll_create1!(0)
    setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
    changeSignalMask(signalState, SignalMaskHow.SETMASK, USR1, interrupt)
    requestSignal(harness.signals, Signal.SIGUSR1, true)

    const dv = new DataView(harness.memory.buffer)
    dv.setBigUint64(64, 0n, true)
    const forever = -1n as unknown as number
    expect(harness.abi.imports.epoll_pwait!(epfd, 256, 4, forever, 64, 128)).toBe(0)
    expect(dv.getInt32(128, true)).toBe(READY_COUNT)
    expect(handlerRuns).toBe(0)
    expect(signalMask(signalState)).toBe(USR1)
    changeSignalMask(signalState, SignalMaskHow.SETMASK, 0n, interrupt)
    expect(takeSignalWithInfo(signalState, interrupt).signal).toBe(Signal.SIGUSR1)
  })

  for (const [wait, timeoutNs] of [
    ["blocking", -1n],
    ["zero-timeout", 0n],
  ] as const) {
    test(`an unmasked ${wait} epoll_pwait returns ready events, then runs the pending signal's handler`, () => {
      const countsInHandler: number[] = []
      let harness!: ReturnType<typeof makeEpollAbiHarness>
      const dispatcher = new SignalDispatcher({
        signalView: () => harness.abi.signalView,
        checkFatal: () => {},
      })
      dispatcher.bind(() => {
        countsInHandler.push(new DataView(harness.memory.buffer).getInt32(128, true))
        takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
        return DispatchFlags.RAN
      })
      harness = makeEpollAbiHarness({
        dispatcher,
        onWaitPoll: () => ({ errno: 0, count: 1, payload: new Uint8Array(16) }),
      })
      const { signalState, interrupt } = harness.signals
      setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
      const epfd = harness.abi.imports.epoll_create1!(0)
      requestSignal(harness.signals, Signal.SIGUSR1, true)
      const timeout = timeoutNs as unknown as number
      expect(harness.abi.imports.epoll_pwait!(epfd, 256, 4, timeout, 0, 128)).toBe(0)
      // The handler ran once, after the reply was written.
      expect(countsInHandler).toEqual([1])
    })
  }

  test("an unmasked epoll_pwait of a guest without a dispatcher takes the signal before ready events", () => {
    const harness = makeEpollAbiHarness({
      onWaitPoll: () => ({ errno: 0, count: 1, payload: new Uint8Array(16) }),
    })
    const { signalState, interrupt } = harness.signals
    setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
    const epfd = harness.abi.imports.epoll_create1!(0)
    requestSignal(harness.signals, Signal.SIGUSR1, true)
    const forever = -1n as unknown as number
    expect(harness.abi.imports.epoll_pwait!(epfd, 256, 4, forever, 0, 128)).toBe(-EINTR)
    expect(takeSignalWithInfo(signalState, interrupt).signal).toBe(Signal.SIGUSR1)
  })

  test("epoll_pwait siglongjmp unwind skips mask restoration while still calling eventFdUnwatch; fork landing returns 1; secondary swaps only private mask", () => {
    const USR1 = 1n << BigInt(Signal.SIGUSR1 - 1)
    const USR2 = 1n << BigInt(Signal.SIGUSR2 - 1)
    const siglongjmpSentinel = new WebAssembly.Exception(
      new WebAssembly.Tag({ parameters: [] }),
      [],
    )

    // 1. siglongjmp unwind after enrolling waitToken bypasses normal-return mask restoration while releasing wait token.
    let unwindHarness!: ReturnType<typeof makeEpollAbiHarness>
    const unwindDispatcher = new SignalDispatcher({
      signalView: () => unwindHarness.abi.signalView,
      checkFatal: () => {},
    })
    unwindDispatcher.bind(() => {
      throw siglongjmpSentinel
    })
    unwindHarness = makeEpollAbiHarness({
      dispatcher: unwindDispatcher,
      onWait: () => {
        requestSignal(unwindHarness.signals, Signal.SIGUSR1, true)
      },
    })
    const epfd = unwindHarness.abi.imports.epoll_create1!(0)
    const dv = new DataView(unwindHarness.memory.buffer)
    setSignalDisposition(
      unwindHarness.signals.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
      unwindHarness.signals.interrupt,
    )
    changeSignalMask(
      unwindHarness.signals.signalState,
      SignalMaskHow.SETMASK,
      USR1,
      unwindHarness.signals.interrupt,
    )
    dv.setBigUint64(64, 0n, true)
    let thrown: unknown
    try {
      unwindHarness.abi.imports.epoll_pwait!(epfd, 256, 4, -1n as unknown as number, 64, 128)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(siglongjmpSentinel)
    // Mask stays at tempMask (0n) — normal-return restoration was bypassed!
    expect(signalMask(unwindHarness.signals.signalState)).toBe(0n)
    // Wait token WAS enrolled in probe and released by cleanup!
    expect(unwindHarness.unwatched.length).toBe(1)

    // 2. Fork landing returns 1.
    let landHarness!: ReturnType<typeof makeEpollAbiHarness>
    const landDispatcher = new SignalDispatcher({
      signalView: () => landHarness.abi.signalView,
      hasPendingLanding: () => landHarness.abi.isLandingPending,
      checkFatal: () => {},
    })
    landDispatcher.bind(() => {
      takeSignalWithInfo(landHarness.signals.signalState, landHarness.signals.interrupt)
      landHarness.abi.markLandingPending()
      return DispatchFlags.RAN
    })
    landHarness = makeEpollAbiHarness({ dispatcher: landDispatcher })
    const landEpfd = landHarness.abi.imports.epoll_create1!(0)
    setSignalDisposition(
      landHarness.signals.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
      landHarness.signals.interrupt,
    )
    requestSignal(landHarness.signals, Signal.SIGUSR1, true)
    expect(
      landHarness.abi.imports.epoll_pwait!(landEpfd, 256, 4, -1n as unknown as number, 0, 128),
    ).toBe(1)

    // 3. Secondary pthread swaps ONLY its private mask, leaving main process signalState mask untouched!
    const maskOps: { how: number; set: bigint | undefined }[] = []
    const secHarness = makeEpollAbiHarness({
      signalClaim: SignalClaim.PROCESS_WIDE,
      onThreadMask: (how, set) => {
        maskOps.push({ how, set })
        return USR1
      },
    })
    const secEpfd = secHarness.abi.imports.epoll_create1!(0)
    const secDv = new DataView(secHarness.memory.buffer)
    changeSignalMask(
      secHarness.signals.signalState,
      SignalMaskHow.SETMASK,
      USR1,
      secHarness.signals.interrupt,
    )
    secDv.setBigUint64(64, USR2, true)
    expect(
      secHarness.abi.imports.epoll_pwait!(secEpfd, 256, 4, 0n as unknown as number, 64, 128),
    ).toBe(0)
    expect(secDv.getInt32(128, true)).toBe(0)
    // Main process signal mask was NEVER modified by the secondary pthread!
    expect(signalMask(secHarness.signals.signalState)).toBe(USR1)
    // Secondary swapped to USR2 then restored USR1!
    expect(maskOps).toEqual([
      { how: SignalMaskHow.SETMASK, set: USR2 },
      { how: SignalMaskHow.SETMASK, set: USR1 },
    ])
  })

  const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
  const USR2_BIT = 1n << BigInt(Signal.SIGUSR2 - 1)
  const hostFailures = [
    ["filesystem error", () => new FilesystemError(EPIPE), EPIPE],
    ["process error", () => new ProcessError(ProcessErrno.PERM, "refused"), EPERM],
    ["failed allocation", () => new RangeError("Array buffer allocation failed"), ENOMEM],
  ] as const
  const waits = [
    ["blocking", -1n],
    ["zero-timeout", 0n],
  ] as const

  for (const [failure, createError, errno] of hostFailures) {
    for (const [wait, timeoutNs] of waits) {
      test(`epoll_pwait restores the caller's mask after a ${failure} in a ${wait} wait and delivers what it lets in`, () => {
        // The caller blocks USR2. The wait blocks USR1 instead, which arrives before the failure.
        const handlerMasks: bigint[] = []
        let harness!: ReturnType<typeof makeEpollAbiHarness>
        const dispatcher = new SignalDispatcher({
          signalView: () => harness.abi.signalView,
          checkFatal: () => {},
        })
        dispatcher.bind(() => {
          handlerMasks.push(signalMask(harness.signals.signalState))
          takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
          return DispatchFlags.RAN
        })
        harness = makeEpollAbiHarness({
          dispatcher,
          onWaitPoll: () => {
            requestSignal(harness.signals, Signal.SIGUSR1, true)
            expect(signalMask(harness.signals.signalState)).toBe(USR1_BIT)
            throw createError()
          },
        })
        const { signalState, interrupt } = harness.signals
        setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
        changeSignalMask(signalState, SignalMaskHow.SETMASK, USR2_BIT, interrupt)
        new DataView(harness.memory.buffer).setBigUint64(64, USR1_BIT, true)
        const epfd = harness.abi.imports.epoll_create1!(0)
        const rc = harness.abi.imports.epoll_pwait!(
          epfd,
          256,
          4,
          timeoutNs as unknown as number,
          64,
          128,
        )
        expect(rc).toBe(-errno)
        expect(signalMask(signalState)).toBe(USR2_BIT)
        expect(handlerMasks).toEqual([USR2_BIT])
      })
    }
  }

  test("a masked epoll_pwait that fails while a signal is pending restores the mask and leaves it pending", () => {
    // The caller blocks a pending USR1 and the wait lets it in. The wait still looks for events
    // first, and that fails.
    let handlerRuns = 0
    let harness!: ReturnType<typeof makeEpollAbiHarness>
    const dispatcher = new SignalDispatcher({
      signalView: () => harness.abi.signalView,
      checkFatal: () => {},
    })
    dispatcher.bind(() => {
      handlerRuns++
      takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
      return DispatchFlags.RAN
    })
    harness = makeEpollAbiHarness({
      dispatcher,
      onWaitPoll: () => {
        throw new FilesystemError(EPIPE)
      },
    })
    const { signalState, interrupt } = harness.signals
    setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
    changeSignalMask(signalState, SignalMaskHow.SETMASK, USR1_BIT, interrupt)
    requestSignal(harness.signals, Signal.SIGUSR1, true)
    new DataView(harness.memory.buffer).setBigUint64(64, 0n, true)
    const epfd = harness.abi.imports.epoll_create1!(0)
    const forever = -1n as unknown as number
    expect(harness.abi.imports.epoll_pwait!(epfd, 256, 4, forever, 64, 128)).toBe(-EPIPE)
    expect(signalMask(signalState)).toBe(USR1_BIT)
    expect(handlerRuns).toBe(0)
    changeSignalMask(signalState, SignalMaskHow.SETMASK, 0n, interrupt)
    expect(takeSignalWithInfo(signalState, interrupt).signal).toBe(Signal.SIGUSR1)
  })

  for (const [wait, timeoutNs] of waits) {
    test(`epoll_pwait rethrows an error without an errno from a ${wait} wait`, () => {
      const bug = new TypeError("service went away")
      const harness = makeEpollAbiHarness({
        onWaitPoll: () => {
          throw bug
        },
      })
      new DataView(harness.memory.buffer).setBigUint64(64, USR1_BIT, true)
      const epfd = harness.abi.imports.epoll_create1!(0)
      const call = () =>
        harness.abi.imports.epoll_pwait!(epfd, 256, 4, timeoutNs as unknown as number, 64, 128)
      expect(call).toThrow(bug)
    })
  }

  const brokenHandlers = [
    [
      "a forbidden import during a fork landing",
      (abi: ProcessABI) => {
        abi.markLandingPending()
        abi.imports.epoll_create1!(0)
      },
      "pending fork landing",
    ],
    [
      "a failed continuation",
      () => {
        throw new ContinuationFailure("replay diverged")
      },
      "replay diverged",
    ],
  ] as const
  for (const [cause, breakWorker, message] of brokenHandlers) {
    test(`epoll_pwait does not turn ${cause} in a handler into an errno`, () => {
      let harness!: ReturnType<typeof makeEpollAbiHarness>
      const dispatcher = new SignalDispatcher({
        signalView: () => harness.abi.signalView,
        checkFatal: () => {},
      })
      dispatcher.bind(() => {
        takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
        breakWorker(harness.abi)
        return DispatchFlags.RAN
      })
      harness = makeEpollAbiHarness({ dispatcher })
      const { signalState, interrupt } = harness.signals
      setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
      const epfd = harness.abi.imports.epoll_create1!(0)
      requestSignal(harness.signals, Signal.SIGUSR1, true)
      const call = () =>
        harness.abi.imports.epoll_pwait!(epfd, 256, 4, -1n as unknown as number, 64, 128)
      expect(call).toThrow(message)
    })
  }

  test("epoll_pwait on a secondary restores the thread's own mask after a host error", () => {
    const maskOps: (bigint | undefined)[] = []
    const harness = makeEpollAbiHarness({
      signalClaim: SignalClaim.PROCESS_WIDE,
      onThreadMask: (_how, set) => {
        maskOps.push(set)
        return USR2_BIT
      },
      onWaitPoll: () => {
        throw new FilesystemError(EPIPE)
      },
    })
    new DataView(harness.memory.buffer).setBigUint64(64, USR1_BIT, true)
    const epfd = harness.abi.imports.epoll_create1!(0)
    const rc = harness.abi.imports.epoll_pwait!(epfd, 256, 4, -1n as unknown as number, 64, 128)
    expect(rc).toBe(-EPIPE)
    expect(maskOps).toEqual([USR1_BIT, USR2_BIT])
    expect(harness.unwatched.length).toBe(1)
  })

  // The wait wakes for a signal the image takes, and its dispatch runs no handler: the main image's
  // libc finds no handler for the claimed signal, and a secondary's hint is stale when it claims.
  for (const claim of [SignalClaim.MAIN, SignalClaim.PROCESS_WIDE]) {
    test(`epoll_pwait on a ${claim} image resumes when a wake ran no handler (ERESTARTNOHAND)`, () => {
      const READY = { errno: 0, count: 1, payload: new Uint8Array(12) }
      const PENDING = { errno: 0, count: 0, payload: new Uint8Array(0) }
      for (const handlerRuns of [false, true]) {
        const hint = new Int32Array(new SharedArrayBuffer(4))
        let harness!: ReturnType<typeof makeEpollAbiHarness>
        let polls = 0
        let dispatches = 0
        const dispatcher = new SignalDispatcher({
          signalView: () => harness.abi.signalView,
          checkFatal: () => {},
          signalClaim: claim,
        })
        dispatcher.bind(() => {
          dispatches++
          if (claim === SignalClaim.MAIN)
            takeSignalWithInfo(harness.signals.signalState, harness.signals.interrupt)
          else Atomics.store(hint, 0, NO_THREAD_SIGNAL)
          return handlerRuns ? DispatchFlags.RAN : 0
        })
        harness = makeEpollAbiHarness({
          signalClaim: claim,
          dispatcher,
          threadSignal: hint,
          onWaitPoll: () => (polls++ < 2 ? PENDING : READY),
          onWait: () => {
            if (dispatches > 0) return
            if (claim === SignalClaim.MAIN) requestSignal(harness.signals, Signal.SIGUSR1, true)
            else Atomics.store(hint, 0, Signal.SIGUSR1)
          },
        })
        setSignalDisposition(
          harness.signals.signalState,
          Signal.SIGUSR1,
          SignalDisposition.HANDLE,
          harness.signals.interrupt,
        )
        const epfd = harness.abi.imports.epoll_create1!(0)
        const rc = harness.abi.imports.epoll_pwait!(epfd, 256, 4, -1n as unknown as number, 0, 128)
        expect(dispatches).toBe(1)
        if (handlerRuns) {
          expect(rc).toBe(-EINTR)
          continue
        }
        expect(rc).toBe(0)
        expect(new DataView(harness.memory.buffer).getInt32(128, true)).toBe(1)
      }
    })
  }
})

describe("Slice S3: multi-Worker pthread signalfd-in-epoll & dup2 waking parked poll(epfd)", () => {
  const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
  const DUP_EXACT = 2

  test("secondary pthread waiting first on signalfd in epoll_pwait neither sees readiness nor consumes EPOLLONESHOT; main then consumes it", async () => {
    const EXTRA_IMPORTS = `
      (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
      (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
      (import "runtime_proc" "process_id" (func $getpid (result i32)))
      (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
    `
    const guests = new SiblingGuests()
    cleanups.push(() => guests.dispose())
    const main = `
      ;; Block SIGUSR1, raise SIGUSR1 on self, open signalfd(USR1), add to epfd with EPOLLIN|EPOLLONESHOT.
      (i64.store (i32.const 4200) (i64.const ${USR1_BIT}))
      (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 4200) (i32.const 0)))
      (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
      (i32.store (i32.const ${SECOND_FD}) (call $signalfd (i32.const -1) (i32.const 4200) (i32.const 0)))
      (i32.store (i32.const ${MAIN_FD}) (call $epoll_create1 (i32.const 0)))
      (i32.store (i32.const 4216) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT | 0}))
      (i64.store (i32.const 4224) (i64.const 77))
      (drop (call $epoll_ctl ${loaded(MAIN_FD)} (i32.const ${EpollCtlOp.ADD}) ${loaded(SECOND_FD)} (i32.const 4216)))
      ${spawnThread()}
      ${awaitWord(DONE)}
      ;; Main thread calls epoll_pwait(0): MUST still see 1 event with data=77 (ONESHOT was NOT consumed by secondary)!
      ${keep(2, `(call $epoll_pwait ${loaded(MAIN_FD)} (i32.const 4300) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 4240))`)}
      ${keep(3, `(i32.load (i32.const 4240))`)}
      ${keep(4, `(i32.wrap_i64 (i64.load (i32.const 4308)))`)}
      ;; Second call by main MUST see 0 (ONESHOT now consumed by main!).
      (drop (call $epoll_pwait ${loaded(MAIN_FD)} (i32.const 4300) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 4240)))
      ${keep(5, `(i32.load (i32.const 4240))`)}
    `
    const thread = `
      ;; Secondary pthread waits 25ms on epfd: MUST time out with rc=0, count=0!
      ${keep(0, `(call $epoll_pwait ${loaded(MAIN_FD)} (i32.const 4400) (i32.const 4) (i64.const 25000000) (i32.const 0) (i32.const 4464))`)}
      ${keep(1, `(i32.load (i32.const 4464))`)}
    `
    const exit = (
      await guests.program.settled(await guests.start(await threaded(main, thread, EXTRA_IMPORTS)))
    ).exit
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(guests.answers(6)).toEqual([0, 0, 0, 1, 77, 0])
  }, 20_000)

  test("sibling dup2 replacement wakes parked indefinite poll_oneoff(epfd)", async () => {
    const EXTRA_IMPORTS = `
      (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
      (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
      (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
    `
    const guests = new SiblingGuests()
    cleanups.push(() => guests.dispose())
    const main = `
      ;; Idle epfd at MAIN_FD; ready eventfd(1) at SECOND_FD.
      (i32.store (i32.const ${MAIN_FD}) (call $epoll_create1 (i32.const 0)))
      (i32.store (i32.const ${SECOND_FD}) (call $eventfd (i32.const 1) (i32.const 0)))
      ${spawnThread()}
      ;; Indefinite poll_oneoff(FD_READ, MAIN_FD) with NO clock timeout!
      (i64.store (i32.const 4500) (i64.const 88))
      (i32.store8 (i32.const 4508) (i32.const ${EVENTTYPE_FD_READ}))
      (i32.store (i32.const 4516) ${loaded(MAIN_FD)})
      ${set(GO)}
      ${keep(0, `(call $poll_oneoff (i32.const 4500) (i32.const 4600) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(1, loaded(MAIN_COUNT))}
      ${awaitWord(DONE)}
    `
    const thread = `
      ${awaitWord(GO)}
      ${settle}
      ;; Replace idle epfd with ready eventfd(1) -> MUST wake parked poll_oneoff(epfd)!
      (drop (call $fd_dup ${loaded(SECOND_FD)} ${loaded(MAIN_FD)} (i32.const ${DUP_EXACT})))
    `
    const exit = (
      await guests.program.settled(await guests.start(await threaded(main, thread, EXTRA_IMPORTS)))
    ).exit
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(guests.answers(2)).toEqual([0, 1])
  }, 20_000)
})

describe("Slice S3: Round 1 review regressions", () => {
  test("KernelSocketTable.connectTcp pending outbound connect refreshes attached SocketEpollSlab slot from POLLOUT|POLLHUP to 0", async () => {
    const ns = await NetNamespace.create()
    const table = new KernelSocketTable(ns)
    try {
      const sock = table.createSocket(
        NetDomain.INET4,
        NetType.STREAM,
        NetProtocol.DEFAULT,
      ) as KernelSocketEndpoint
      const slab = new SharedArrayBuffer(SOCKET_EPOLL_SLAB_BYTES)
      const words = new Int32Array(slab)
      sock.attachEpollSlot(3, words, () => {})
      // Fresh unbound TCP stream starts at POLLOUT | POLLHUP (20).
      expect(readSocketEpollSlot(words, 3).mask).toBe(PollEvent.POLLOUT | PollEvent.POLLHUP)
      expect(socketPollState(sock.readiness())).toBe(PollEvent.POLLOUT | PollEvent.POLLHUP)

      // Start an async pending outbound connect: slab slot MUST refresh immediately to 0!
      const pendingConnect = () => new Promise<never>(() => {})
      const res = table.connectTcp(
        sock,
        { domain: NetDomain.INET4, address: "192.0.2.1", port: 80 },
        { connect: pendingConnect },
      )
      expect(res.kind).toBe("pending")
      expect(socketPollState(sock.readiness())).toBe(0)
      expect(readSocketEpollSlot(words, 3).mask).toBe(0)
      sock.detachEpollSlot(3)
    } finally {
      table.dispose()
      ns.dispose()
    }
  })

  test("nested signalfd (1-level & 2-level): secondary-thread and foreign-pid polls never corrupt inner.inEventSeq or cause duplicate EPOLLET edges", async () => {
    const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
    const pendingByPid = new Map<number, bigint>([[10, USR1_BIT]])
    const registry = new EpollRegistry({
      readPendingSignals: (pid) => pendingByPid.get(pid) ?? 0n,
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const sfdOfd = new CanonicalOfd({
      kind: OfdResourceKind.SIGNALFD,
      state: createSignalfdState(USR1_BIT),
    })
    const inner = makeEpollOfd(registry)
    const outer = makeEpollOfd(registry)
    const grand = makeEpollOfd(registry)

    // grand -> outer -> inner -> signalfd (all EPOLLET)
    await registry.ctl({
      epOfd: inner,
      targetOfd: sfdOfd,
      targetFd: 4,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 1n,
      caller: MAIN_CALLER(10),
      fds,
    })
    await registry.ctl({
      epOfd: outer,
      targetOfd: inner,
      targetFd: 5,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 2n,
      caller: MAIN_CALLER(10),
      fds,
    })
    await registry.ctl({
      epOfd: grand,
      targetOfd: outer,
      targetFd: 6,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 3n,
      caller: MAIN_CALLER(10),
      fds,
    })

    const grandState = (grand.resource as { state: ReturnType<typeof createEpollState> }).state
    const outerState = (outer.resource as { state: ReturnType<typeof createEpollState> }).state

    // 1. Main polls grand -> 1 hit, then 0 hits.
    expect(registry.evaluate(grandState, MAIN_CALLER(10), 4, true).events.length).toBe(1)
    expect(registry.evaluate(grandState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    // 2. Secondary pthread AND foreign pid poll both outer and grand -> 0 hits, zero corruption!
    expect(registry.evaluate(outerState, SECONDARY_CALLER(10), 4, true).events.length).toBe(0)
    expect(registry.evaluate(grandState, SECONDARY_CALLER(10), 4, true).events.length).toBe(0)
    expect(registry.evaluate(grandState, MAIN_CALLER(99), 4, true).events.length).toBe(0)

    // 3. Main polls grand again -> MUST still see 0 (no duplicate EPOLLET edge!).
    expect(registry.evaluate(grandState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    // 4. Drain signal, observe quiet, then re-raise -> MUST fire 1 fresh edge!
    pendingByPid.set(10, 0n)
    expect(registry.evaluate(grandState, MAIN_CALLER(10), 4, true).events.length).toBe(0)
    pendingByPid.set(10, USR1_BIT)
    registry.notifySignalPublished(10, Signal.SIGUSR1)
    expect(registry.evaluate(grandState, MAIN_CALLER(10), 4, true).events.length).toBe(1)
    expect(registry.evaluate(grandState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    registry.releaseOfd(grand)
    registry.releaseOfd(outer)
    registry.releaseOfd(inner)
    registry.releaseOfd(sfdOfd)
  })

  test("EpollRegistry quarantines slot when unwatchSocket rejects and emits zero unhandledRejection on watchSocket ENOMEM", async () => {
    const slab = new SharedArrayBuffer(SOCKET_EPOLL_SLAB_BYTES)
    const assignedSlots: number[] = []
    let failNextWatch = false
    let failUnwatch = true
    const registry = new EpollRegistry({
      watchSocket: async (_endpointId, slotIndex, needsSlab) => {
        if (failNextWatch) {
          throw new VfsErrnoError(Errno.ENOMEM, "budget exceeded")
        }
        assignedSlots.push(slotIndex)
        return needsSlab ? { slab } : {}
      },
      unwatchSocket: async () => {
        if (failUnwatch) throw new VfsErrnoError(Errno.EIO, "unwatch unacknowledged")
      },
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const ep = makeEpollOfd(registry)
    const sock1 = new CanonicalOfd({
      kind: OfdResourceKind.SOCKET_END,
      endpointId: 1,
      datagram: false,
    })
    const sock2 = new CanonicalOfd({
      kind: OfdResourceKind.SOCKET_END,
      endpointId: 2,
      datagram: false,
    })
    const sock3 = new CanonicalOfd({
      kind: OfdResourceKind.SOCKET_END,
      endpointId: 3,
      datagram: false,
    })

    // 1. Watch sock1 -> gets slot 0; DEL triggers unwatchSocket rejection -> slot 0 MUST be quarantined!
    await registry.ctl({
      epOfd: ep,
      targetOfd: sock1,
      targetFd: 10,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 1n,
      caller: MAIN_CALLER(),
      fds,
    })
    expect(assignedSlots).toEqual([0])
    await registry.ctl({
      epOfd: ep,
      targetOfd: sock1,
      targetFd: 10,
      op: EpollCtlOp.DEL,
      rawEvents: 0,
      data: 0n,
      caller: MAIN_CALLER(),
      fds,
    })
    await Promise.resolve()
    await Promise.resolve()

    // Watch sock2 -> MUST receive a fresh slot (1), NOT quarantined slot 0!
    failUnwatch = false
    await registry.ctl({
      epOfd: ep,
      targetOfd: sock2,
      targetFd: 11,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 2n,
      caller: MAIN_CALLER(),
      fds,
    })
    expect(assignedSlots).toEqual([0, 1])

    // 2. Rejected watchSocket (ENOMEM) must propagate Errno.ENOMEM with ZERO unhandledRejection!
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      failNextWatch = true
      await expectAsyncErrno(
        () =>
          registry.ctl({
            epOfd: ep,
            targetOfd: sock3,
            targetFd: 12,
            op: EpollCtlOp.ADD,
            rawEvents: EpollEventFlag.EPOLLIN,
            data: 3n,
            caller: MAIN_CALLER(),
            fds,
          }),
        Errno.ENOMEM,
      )
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
      registry.releaseOfd(ep)
      registry.releaseOfd(sock1)
      registry.releaseOfd(sock2)
      registry.releaseOfd(sock3)
    }
  })

  test("PageRequests.askOrThrow preserves ENOMEM/ENOSPC/ENOTSUP from SocketEpollPageBridge and fails closed on unwatch", async () => {
    const tinyPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(32_768),
      counts: { fixedBuffer: true, privateMemory: true, sharedMemory: true },
    })
    const tinyLedger = new SharedMemoryLedger(tinyPlatform)
    const bridge = new SocketEpollPageBridge({
      reservations: tinyLedger.openRuntime(tinyPlatform),
      deliverWakes: async () => {},
    })
    let routerAttached = true
    bridge.setRouter({
      watchSocketEpoll: () => {},
      unwatchSocketEpoll: () => {},
    })

    const page = new PageRequests(() => (event) => {
      if (event.type === SocketEpollEventType.WATCH) {
        if (!routerAttached) {
          page.answered(event.request, {
            ok: false,
            error: { message: "unavailable", errno: Errno.ENOTSUP },
          })
          return
        }
        void bridge.watchSocketEpoll(event.endpointId, event.slotIndex, event.needsSlab).then(
          (value) => page.answered(event.request, { ok: true, value }),
          (err: unknown) =>
            page.answered(event.request, {
              ok: false,
              error: {
                message: err instanceof Error ? err.message : String(err),
                errno: err instanceof VfsErrnoError ? err.errno : Errno.EIO,
              },
            }),
        )
        return
      }
      if (event.type === SocketEpollEventType.UNWATCH) {
        if (!routerAttached) {
          page.answered(event.request, {
            ok: false,
            error: { message: "unavailable", errno: Errno.ENOTSUP },
          })
          return
        }
        bridge.unwatchSocketEpoll(event.endpointId, event.slotIndex)
        page.answered(event.request, { ok: true, value: true })
      }
    })

    const askWatch = (endpointId: number, slotIndex: number, needsSlab: boolean) =>
      page.askOrThrow((request) => ({
        type: SocketEpollEventType.WATCH,
        endpointId,
        slotIndex,
        needsSlab,
        request,
      }))
    const askUnwatch = (endpointId: number, slotIndex: number) =>
      page.askOrThrow((request) => ({
        type: SocketEpollEventType.UNWATCH,
        endpointId,
        slotIndex,
        request,
      }))

    try {
      // 1. Tight 32 KiB budget -> Errno.ENOMEM (NOT Errno.EIO)!
      await expectAsyncErrno(() => askWatch(1, 0, true), Errno.ENOMEM)
      // 2. Out-of-range slot -> Errno.ENOSPC (NOT Errno.EIO)!
      await expectAsyncErrno(() => askWatch(1, SOCKET_EPOLL_SLAB_SLOTS, true), Errno.ENOSPC)
      // 3. Missing bridge/handler on unwatch -> Errno.ENOTSUP (fails closed)!
      routerAttached = false
      await expectAsyncErrno(() => askUnwatch(1, 0), Errno.ENOTSUP)
    } finally {
      bridge.dispose()
    }
  })

  test("cancelled pipe ADD does not strand a concurrent sibling ADD, and refused pipe map rejects ENOTSUP without committing", async () => {
    const controller = new PipeController({ capacity: 64 })
    const handle = controller.sharedHandle()
    const reader = controller.retain(10, PipeDirection.READ)
    const writer = controller.retain(10, PipeDirection.WRITE)
    const readEnd = reader.handle()
    let mapGate = Promise.withResolvers<void>()
    let refuseMap = false
    const relay = new PipeRingRelay({
      async map(pipeId) {
        await mapGate.promise
        if (refuseMap || pipeId !== handle.id) return undefined
        return handle
      },
      async release(reservation) {
        controller.release(reservation)
        return true
      },
      unmap() {},
    })
    const registry = new EpollRegistry({ pipeRelay: relay })
    const fds = new ProcessFdTable(undefined, {
      lockOwnerPid: 10,
      slotTable: {
        capacity: FAKE_SLOT_CAPACITY,
        writeSlot() {},
        clearSlot() {},
      } as never,
      endpointHolds: {
        holdsEndpoints: () => true,
        retire: async () => {},
        ended() {},
        inherit: async () => {
          throw new Error("unused")
        },
      },
    })
    const ep1 = makeEpollOfd(registry)
    const ep2 = makeEpollOfd(registry)
    const pipeFd = fds.installEndpoint({
      kind: SlotKind.PIPE,
      secondary: false,
      endpointId: 0,
      grant: { base: RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE, inheriting: 0n },
      cloexec: false,
      ring: {
        ring: {
          pipeId: readEnd.id,
          pid: readEnd.pid,
          slot: readEnd.slot,
          incarnation: readEnd.incarnation,
          directoryWake: false,
        },
        installer: 1,
      },
    })
    const pipeOfd = fds.get(pipeFd)!.ofd
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      // 1. Two concurrent ADDs on the same pipe OFD; Caller 1 invalidates while Caller 2 commits.
      const add1 = registry.ctl({
        epOfd: ep1,
        targetOfd: pipeOfd,
        targetFd: pipeFd,
        op: EpollCtlOp.ADD,
        rawEvents: EpollEventFlag.EPOLLIN,
        data: 1n,
        caller: MAIN_CALLER(10),
        fds,
        isStillValid: () => false,
      })
      const add2 = registry.ctl({
        epOfd: ep2,
        targetOfd: pipeOfd,
        targetFd: pipeFd,
        op: EpollCtlOp.ADD,
        rawEvents: EpollEventFlag.EPOLLIN,
        data: 2n,
        caller: MAIN_CALLER(10),
        fds,
        isStillValid: () => true,
      })
      mapGate.resolve()
      await expectAsyncErrno(() => add1, Errno.EBADF)
      await add2
      expect(registry.watchCount).toBe(1)
      expect(relay.mapped).toBe(1)

      // Writing 1 byte MUST still make ep2 readable (sibling ADD was NOT stranded!).
      expect(writer.tryWrite([new Uint8Array([99])])).toBe(1)
      const ep2State = (ep2.resource as { state: ReturnType<typeof createEpollState> }).state
      expect(registry.evaluate(ep2State, MAIN_CALLER(10), 4, true).events.length).toBe(1)

      // Tear down ep2 -> relay unmaps cleanly.
      registry.releaseOfd(ep2)
      expect(relay.mapped).toBe(0)

      // 2. Refused pipe map rejects with ENOTSUP, commits 0 watches, and emits 0 unhandledRejections.
      refuseMap = true
      mapGate = Promise.withResolvers<void>()
      const ep3 = makeEpollOfd(registry)
      const refusedAdd = registry.ctl({
        epOfd: ep3,
        targetOfd: pipeOfd,
        targetFd: pipeFd,
        op: EpollCtlOp.ADD,
        rawEvents: EpollEventFlag.EPOLLIN,
        data: 3n,
        caller: MAIN_CALLER(10),
        fds,
      })
      mapGate.resolve()
      await expectAsyncErrno(() => refusedAdd, Errno.ENOTSUP)
      expect(registry.watchCount).toBe(0)
      expect(relay.mapped).toBe(0)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
      registry.releaseOfd(ep3)
    } finally {
      process.off("unhandledRejection", onUnhandled)
      registry.releaseOfd(ep1)
      registry.releaseOfd(pipeOfd)
      reader.close()
      writer.close()
      controller.dispose()
    }
  })

  test("concurrent first signalfd and TTY ADDs serialize watches so a cancelled first ADD never disables a surviving watch", async () => {
    const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
    const signalCalls: [number, boolean][] = []
    const ttyCalls: boolean[] = []
    let signalGate = Promise.withResolvers<void>()
    let ttyGate = Promise.withResolvers<void>()
    let failSignal = false
    let failTty = false

    const registry = new EpollRegistry({
      readPendingSignals: () => 0n,
      watchSignal: async (pid, watching) => {
        if (watching && failSignal) throw new VfsErrnoError(Errno.EIO, "signal watch failed")
        signalCalls.push([pid, watching])
        if (watching) await signalGate.promise
      },
      watchTty: async (watching) => {
        if (watching && failTty) throw new VfsErrnoError(Errno.EIO, "tty watch failed")
        ttyCalls.push(watching)
        if (watching) await ttyGate.promise
      },
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const ep1 = makeEpollOfd(registry)
    const ep2 = makeEpollOfd(registry)
    const sfd = new CanonicalOfd({
      kind: OfdResourceKind.SIGNALFD,
      state: createSignalfdState(USR1_BIT),
    })
    const tty = new CanonicalOfd({ kind: OfdResourceKind.TTY, endpointId: 1, role: "slave" })

    // 1. Concurrent first signalfd ADDs on pid 10: Caller 1 invalidates, Caller 2 commits.
    const sAdd1 = registry.ctl({
      epOfd: ep1,
      targetOfd: sfd,
      targetFd: 4,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 1n,
      caller: MAIN_CALLER(10),
      fds,
      isStillValid: () => false,
    })
    const sAdd2 = registry.ctl({
      epOfd: ep2,
      targetOfd: sfd,
      targetFd: 4,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 2n,
      caller: MAIN_CALLER(10),
      fds,
      isStillValid: () => true,
    })
    signalGate.resolve()
    await expectAsyncErrno(() => sAdd1, Errno.EBADF)
    await sAdd2
    await Promise.resolve()
    expect(signalCalls).toEqual([[10, true]])

    // 2. Concurrent first TTY ADDs: Caller 1 invalidates, Caller 2 commits.
    const tAdd1 = registry.ctl({
      epOfd: ep1,
      targetOfd: tty,
      targetFd: 5,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 3n,
      caller: MAIN_CALLER(10),
      fds,
      isStillValid: () => false,
    })
    const tAdd2 = registry.ctl({
      epOfd: ep2,
      targetOfd: tty,
      targetFd: 5,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN,
      data: 4n,
      caller: MAIN_CALLER(10),
      fds,
      isStillValid: () => true,
    })
    ttyGate.resolve()
    await expectAsyncErrno(() => tAdd1, Errno.EBADF)
    await tAdd2
    await Promise.resolve()
    expect(ttyCalls).toEqual([true])

    // 3. Releasing ep2 sends exactly one false for each; subsequent failed acks reject EIO cleanly.
    registry.releaseOfd(ep2)
    await Promise.resolve()
    await Promise.resolve()
    expect(signalCalls).toEqual([
      [10, true],
      [10, false],
    ])
    expect(ttyCalls).toEqual([true, false])

    failSignal = true
    failTty = true
    signalGate = Promise.withResolvers<void>()
    ttyGate = Promise.withResolvers<void>()
    signalGate.resolve()
    ttyGate.resolve()
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: ep1,
          targetOfd: sfd,
          targetFd: 4,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 5n,
          caller: MAIN_CALLER(10),
          fds,
        }),
      Errno.EIO,
    )
    await expectAsyncErrno(
      () =>
        registry.ctl({
          epOfd: ep1,
          targetOfd: tty,
          targetFd: 5,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 6n,
          caller: MAIN_CALLER(10),
          fds,
        }),
      Errno.EIO,
    )
    registry.releaseOfd(ep1)
    registry.releaseOfd(sfd)
    registry.releaseOfd(tty)
  })

  async function setupNestedSignalfdEpoll(initialPending: bigint) {
    const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
    const USR2_BIT = 1n << BigInt(Signal.SIGUSR2 - 1)
    const pendingByPid = new Map<number, bigint>([[10, initialPending]])
    const registry = new EpollRegistry({
      readPendingSignals: (pid) => pendingByPid.get(pid) ?? 0n,
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const sfdState = createSignalfdState(USR1_BIT)
    const sfdOfd = new CanonicalOfd({ kind: OfdResourceKind.SIGNALFD, state: sfdState })
    const inner = makeEpollOfd(registry)
    const outer = makeEpollOfd(registry)
    const outerFd = fds.install(outer)
    const innerFd = fds.install(inner)
    const sfdFd = fds.install(sfdOfd)
    await registry.ctl({
      epOfd: inner,
      targetOfd: sfdOfd,
      targetFd: sfdFd,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 11n,
      caller: MAIN_CALLER(10),
      fds,
    })
    await registry.ctl({
      epOfd: outer,
      targetOfd: inner,
      targetFd: innerFd,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 22n,
      caller: MAIN_CALLER(10),
      fds,
    })
    return {
      USR1_BIT,
      USR2_BIT,
      pendingByPid,
      registry,
      fds,
      sfdState,
      sfdOfd,
      inner,
      outer,
      outerFd,
      sfdFd,
    }
  }

  test("EPOLL_WAIT_POLL and EVENT_FD_POLL await in-flight nested signalfd maskUpdating without disarming EPOLLONESHOT on stale mask", async () => {
    const { USR2_BIT, pendingByPid, registry, fds, sfdState, sfdOfd, inner, outer, outerFd } =
      await setupNestedSignalfdEpoll(1n << BigInt(Signal.SIGUSR1 - 1))

    // Start in-flight mask replacement maskA(USR1) -> maskB(USR2).
    const maskGate = Promise.withResolvers<void>()
    const maskUpdate = updateSignalfdMask(sfdOfd.id, sfdState, USR2_BIT, {
      setMask: async () => {
        await maskGate.promise
      },
      deleteMask() {},
    })

    const results: bigint[] = []
    const host: EventOpsHost = {
      engine: undefined as never,
      processTable: {
        requireProcess: () => ({ contextKey: 1, taskPid: 10, fds }),
      } as never,
      epoll: registry,
      finishOk: (_state, res) => {
        results.push(res)
      },
      enrollWait() {},
      unwatchWait: () => 0,
    }
    const laneState = {
      activeContextKey: 1,
      detached: false,
      descriptors: undefined,
      view: { payload: new Uint8Array(256) },
    } as never

    // Dispatch EPOLL_WAIT_POLL and EVENT_FD_POLL on `outer` while maskUpdating is in flight.
    let waitSettled = false
    let pollSettled = false
    const waitPromise = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EPOLL_WAIT_POLL,
      flags: 0,
      arg0: BigInt(outerFd),
      arg1: 4n << 32n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never).then(() => {
      waitSettled = true
    })
    const pollPromise = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EVENT_FD_POLL,
      flags: 0,
      arg0: BigInt(outerFd),
      arg1: 0n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never).then(() => {
      pollSettled = true
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(waitSettled).toBe(false)
    expect(pollSettled).toBe(false)

    // Commit maskB (USR2): USR1 is no longer in mask -> count MUST be 0 AND EPOLLONESHOT still armed!
    maskGate.resolve()
    await maskUpdate
    await waitPromise
    await pollPromise
    expect(results).toEqual([0n, 0n])

    // Now raise USR2 -> proves EPOLLONESHOT was NOT disarmed against stale maskA!
    pendingByPid.set(10, USR2_BIT)
    registry.notifySignalPublished(10, Signal.SIGUSR2)
    const outerState = (outer.resource as { state: ReturnType<typeof createEpollState> }).state
    expect(registry.evaluate(outerState, MAIN_CALLER(10), 4, true).events.length).toBe(1)

    registry.releaseOfd(outer)
    registry.releaseOfd(inner)
    registry.releaseOfd(sfdOfd)
  })

  test("secondary pthread ADD and MOD on a ready signalfd (and nested epoll) wakes a parked main waiter without exposing readiness to secondary", async () => {
    const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
    const registry = new EpollRegistry({
      readPendingSignals: (pid) => (pid === 10 ? USR1_BIT : 0n),
    })
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 10 })
    const sfdOfd = new CanonicalOfd({
      kind: OfdResourceKind.SIGNALFD,
      state: createSignalfdState(USR1_BIT),
    })
    const ep = makeEpollOfd(registry)
    const epState = (ep.resource as { state: ReturnType<typeof createEpollState> }).state

    // Park a main waiter on `ep`.
    let mainWoke = 0
    const addParkedMainWaiter = () => {
      const token = {
        tokenId: ++mainWoke,
        ofd: ep,
        waiters: epState.waiterTokens,
        wake: () => {
          epState.waiterTokens.delete(token as never)
          mainWoke += 100
        },
      }
      epState.waiterTokens.add(token as never)
    }

    // 1. Secondary pthread calls ADD on already-ready signalfd -> MUST wake parked main waiter!
    addParkedMainWaiter()
    await registry.ctl({
      epOfd: ep,
      targetOfd: sfdOfd,
      targetFd: 4,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 77n,
      caller: SECONDARY_CALLER(10),
      fds,
    })
    expect(mainWoke).toBe(101)

    // Secondary pthread polling `ep` STILL sees 0 events and does NOT consume EPOLLONESHOT.
    expect(registry.evaluate(epState, SECONDARY_CALLER(10), 4, true).events.length).toBe(0)
    // Main thread consumes EPOLLONESHOT once (disarming it).
    expect(registry.evaluate(epState, MAIN_CALLER(10), 4, true).events.length).toBe(1)
    expect(registry.evaluate(epState, MAIN_CALLER(10), 4, true).events.length).toBe(0)

    // 2. Secondary pthread re-arms via MOD -> MUST wake parked main waiter again!
    mainWoke = 0
    addParkedMainWaiter()
    await registry.ctl({
      epOfd: ep,
      targetOfd: sfdOfd,
      targetFd: 4,
      op: EpollCtlOp.MOD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT,
      data: 78n,
      caller: SECONDARY_CALLER(10),
      fds,
    })
    expect(mainWoke).toBe(101)

    registry.releaseOfd(ep)
    registry.releaseOfd(sfdOfd)
  })

  test("UDP first external send, SO_SNDBUF shrink, and listener claimNextAccept refresh attached SocketEpollSlab synchronously", async () => {
    const ns = await NetNamespace.create()
    const table = new KernelSocketTable(ns)
    const slab = new SharedArrayBuffer(SOCKET_EPOLL_SLAB_BYTES)
    const words = new Int32Array(slab)
    try {
      // 1. UDP first external send fills MIN_SOCKBUF (4096) while egress open is pending -> slab clears POLLOUT!
      const dgram1 = udp(table)
      dgram1.setBufferSize("snd", 4_096)
      dgram1.attachEpollSlot(1, words, () => {})
      expect(readSocketEpollSlot(words, 1).mask & PollEvent.POLLOUT).toBe(PollEvent.POLLOUT)
      const pendingEgress = {
        datagram: {
          open: () => new Promise<never>(() => {}),
        },
      }
      expect(sendTo(dgram1, new Uint8Array(4_096), v4("192.0.2.1", 53), pendingEgress)).toBe(0)
      expect(socketPollState(dgram1.readiness()) & PollEvent.POLLOUT).toBe(0)
      expect(readSocketEpollSlot(words, 1).mask & PollEvent.POLLOUT).toBe(0)
      dgram1.detachEpollSlot(1)

      // 2. SO_SNDBUF shrink drops UDP writability without bumping outSeq!
      const dgram2 = udp(table)
      dgram2.setBufferSize("snd", 16_384)
      dgram2.attachEpollSlot(2, words, () => {})
      expect(sendTo(dgram2, new Uint8Array(4_096), v4("192.0.2.2", 53), pendingEgress)).toBe(0)
      const beforeShrink = readSocketEpollSlot(words, 2)
      expect(beforeShrink.mask & PollEvent.POLLOUT).toBe(PollEvent.POLLOUT)
      dgram2.setBufferSize("snd", 4_096)
      const afterShrink = readSocketEpollSlot(words, 2)
      expect(afterShrink.mask & PollEvent.POLLOUT).toBe(0)
      expect(afterShrink.outSeq).toBe(beforeShrink.outSeq)
      dgram2.detachEpollSlot(2)

      // 3. Listener claimNextAccept clears POLLIN in slab BEFORE async commitClaimedAccept!
      const server = table.createSocket(
        NetDomain.INET4,
        NetType.STREAM,
        NetProtocol.DEFAULT,
      ) as KernelSocketEndpoint
      expect(table.bindTcp(server, v4("127.0.0.1", 0))).toBe(0)
      expect(table.listen(server, 4)).toBe(0)
      server.attachEpollSlot(3, words, () => {})
      expect(readSocketEpollSlot(words, 3).mask).toBe(0)
      const port = server.localAddr?.domain === NetDomain.INET4 ? server.localAddr.port : 0
      const client = table.createSocket(
        NetDomain.INET4,
        NetType.STREAM,
        NetProtocol.DEFAULT,
      ) as KernelSocketEndpoint
      expect(table.connectTcp(client, v4("127.0.0.1", port))).toEqual({ kind: "connected" })
      expect(readSocketEpollSlot(words, 3).mask & PollEvent.POLLIN).toBe(PollEvent.POLLIN)
      expect(server.claimNextAccept(1)).toBeDefined()
      expect(readSocketEpollSlot(words, 3).mask & PollEvent.POLLIN).toBe(0)
      expect(server.commitClaimedAccept(1)).toBe(true)
      server.detachEpollSlot(3)
    } finally {
      table.dispose()
      ns.dispose()
    }
  })

  test("same-turn EPOLL_WAIT_POLL and EVENT_FD_POLL run synchronously without microtask gap against SIGNALFD_OPEN mask replacement", async () => {
    const {
      USR1_BIT,
      USR2_BIT,
      pendingByPid,
      registry,
      fds,
      sfdOfd,
      inner,
      outer,
      outerFd,
      sfdFd,
    } = await setupNestedSignalfdEpoll(0n)

    const maskGate = Promise.withResolvers<void>()
    const results: bigint[] = []
    const host: EventOpsHost = {
      engine: undefined as never,
      processTable: {
        requireProcess: () => ({ contextKey: 1, taskPid: 10, fds }),
      } as never,
      epoll: registry,
      signalfdBridge: {
        setMask: async () => {
          await maskGate.promise
        },
        deleteMask() {},
      },
      finishOk: (_state, res) => {
        results.push(res)
      },
      enrollWait() {},
      unwatchWait: () => 0,
    }
    const laneState = {
      activeContextKey: 1,
      detached: false,
      descriptors: undefined,
      view: { payload: new Uint8Array(256) },
    } as never

    // Same synchronous turn: stable polls finish synchronously BEFORE SIGNALFD_OPEN starts!
    const fastWait = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EPOLL_WAIT_POLL,
      flags: 0,
      arg0: BigInt(outerFd),
      arg1: 4n << 32n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never)
    const fastPoll = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EVENT_FD_POLL,
      flags: 0,
      arg0: BigInt(outerFd),
      arg1: 0n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never)
    // Both stable polls MUST have already completed synchronously with 0n (zero microtask gap)!
    expect(results).toEqual([0n, 0n])

    // Still in the same turn: start SIGNALFD_OPEN (maskA -> maskB, held ack), raise USR1, and notify.
    const openUpdate = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.SIGNALFD_OPEN,
      flags: 0,
      arg0: BigInt(sfdFd),
      arg1: USR2_BIT,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never)
    pendingByPid.set(10, USR1_BIT)
    const notifyA = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EPOLL_NOTIFY_SIGNAL,
      flags: 0,
      arg0: BigInt(Signal.SIGUSR1),
      arg1: 0n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never)
    // Polls started while maskUpdating is in flight MUST park until maskB commits!
    const slowWait = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EPOLL_WAIT_POLL,
      flags: 0,
      arg0: BigInt(outerFd),
      arg1: 4n << 32n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never)
    const slowPoll = dispatchEventOp(host, laneState, {
      opcode: VfsOpcode.EVENT_FD_POLL,
      flags: 0,
      arg0: BigInt(outerFd),
      arg1: 0n,
      arg2: 0n,
      payload: new Uint8Array(0),
    } as never)

    await Promise.resolve()
    // Only fastWait(0n), fastPoll(0n), and notifyA(0n) have finished; openUpdate + slow polls wait on maskGate.
    expect(results).toEqual([0n, 0n, 0n])

    // Commit maskB (USR2): slow polls see maskB, NOT stale maskA -> 0 hits, EPOLLONESHOT intact!
    maskGate.resolve()
    await Promise.all([fastWait, fastPoll, openUpdate, notifyA, slowWait, slowPoll])
    expect(results).toEqual([0n, 0n, 0n, BigInt(sfdFd), 0n, 0n])

    // Raise SIGUSR2 -> outer EPOLLONESHOT fires once!
    pendingByPid.set(10, USR2_BIT)
    registry.notifySignalPublished(10, Signal.SIGUSR2)
    const outerState = (outer.resource as { state: ReturnType<typeof createEpollState> }).state
    expect(registry.evaluate(outerState, MAIN_CALLER(10), 4, true).events.length).toBe(1)

    registry.releaseOfd(outer)
    registry.releaseOfd(inner)
    registry.releaseOfd(sfdOfd)
  })

  test("inheriting the second of two independent pipe readers binds the child to B (not A) across descriptionId and WirePipe", async () => {
    const controller = new PipeController({ capacity: 64, relay: "manual" })
    const readA = controller.retain(10, PipeDirection.READ)
    const readB = controller.retain(10, PipeDirection.READ)
    const writer = controller.retain(10, PipeDirection.WRITE)
    const engine = new VfsEngine()
    const releasedCells: string[] = []
    const contexts = new FsContextTable(engine, {
      onCellRelease: (cellId) => releasedCells.push(cellId),
    })
    const registry = new EpollRegistry()
    try {
      readB.fdflags = 4
      expect(readA.descriptionId).toBeDefined()
      expect(readB.descriptionId).toBeDefined()
      expect(readA.descriptionId).not.toBe(readB.descriptionId)

      // Verify WirePipe + request-codec + joinSpawnResources preserves readB.descriptionId verbatim.
      const split = splitSpawnResources(
        [{ kind: NodeKinds.PIPE, endpoint: readB.handle() }],
        undefined,
      )
      const encoded = encodeOwnerRequest({
        executable: "/bin/true",
        argv: ["/bin/true"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
        resources: split.resources,
        bindings: [],
        launchData: false,
      })
      const decoded = decodeOwnerRequest(encoded)
      const decodedPipe = decoded.resources[0] as {
        readonly kind: string
        readonly descriptionId?: string
      }
      expect(decodedPipe?.descriptionId).toBe(readB.descriptionId)
      const sharedPipe = new SharedPipe(controller.sharedHandle())
      const reservation = sharedPipe.reserve(11, PipeDirection.READ)
      const joined = joinSpawnResources(
        [
          {
            kind: ResourceKind.PIPE,
            reservation,
            descriptionId: decodedPipe?.descriptionId,
          },
        ],
        split.attachment,
        (res, fdflags, descId) => {
          const lifetime = new SharedArrayBuffer(4)
          return controller.bind(res, lifetime, fdflags, descId).handle()
        },
      ) as { readonly kind: "pipe"; readonly endpoint: ReturnType<typeof readB.handle> }[]
      const childReadB = attachPipeEndpoint(structuredClone(joined[0]!.endpoint))
      try {
        expect(childReadB.descriptionId).toBe(readB.descriptionId)
        expect(childReadB.fdflags).toBe(4)

        const parent = contexts.createProcess({ contextKey: 1, task: { taskPid: 10 } })
        const child = contexts.createProcess({ contextKey: 2, task: { taskPid: 11 } })
        const readGrant = { base: RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE, inheriting: 0n }
        const fdA = parent.fds.installEndpoint(
          {
            kind: SlotKind.PIPE,
            endpointId: 0,
            secondary: false,
            cloexec: false,
            grant: readGrant,
            ring: {
              ring: { ...readA.kernelEndpoint.ring!, flagsId: "cell-A" },
              installer: 1,
            },
          },
          3,
        )
        const fdB = parent.fds.installEndpoint(
          {
            kind: SlotKind.PIPE,
            endpointId: 0,
            secondary: false,
            cloexec: false,
            grant: readGrant,
            ring: {
              ring: { ...readB.kernelEndpoint.ring!, flagsId: "cell-B" },
              installer: 1,
            },
          },
          4,
        )
        const ofdA = parent.fds.require(fdA).ofd
        const ofdB = parent.fds.require(fdB).ofd
        expect(ofdA).not.toBe(ofdB)

        // Transfer ONLY B into child fd 4 -> MUST bind to ofdB (NOT ofdA) and release redundant cell-child-B!
        const childFd = child.fds.installEndpoint(
          {
            kind: SlotKind.PIPE,
            endpointId: 0,
            secondary: false,
            cloexec: false,
            grant: readGrant,
            ring: {
              ring: { ...childReadB.kernelEndpoint.ring!, flagsId: "cell-child-B" },
              installer: 2,
            },
          },
          4,
        )
        const childOfd = child.fds.require(childFd).ofd
        expect(childOfd).toBe(ofdB)
        expect(childOfd).not.toBe(ofdA)
        expect(releasedCells).toEqual(["cell-child-B"])
        expect(readA.fdflags).toBe(0)
        expect(readB.fdflags).toBe(4)
        expect(childReadB.fdflags).toBe(4)

        // Child ADDs fd 4 to shared epfd; parent DELs fd 4 through B -> succeeds with 0 (NOT ENOENT)!
        const ep = makeEpollOfd(registry)
        parent.fds.install(ep)
        child.fds.install(ep, { retain: true })
        await registry.ctl({
          epOfd: ep,
          targetOfd: childOfd,
          targetFd: 4,
          op: EpollCtlOp.ADD,
          rawEvents: EpollEventFlag.EPOLLIN,
          data: 200n,
          caller: MAIN_CALLER(11),
          fds: child.fds,
        })
        await registry.ctl({
          epOfd: ep,
          targetOfd: ofdB,
          targetFd: 4,
          op: EpollCtlOp.DEL,
          rawEvents: 0,
          data: 0n,
          caller: MAIN_CALLER(10),
          fds: parent.fds,
        })
        registry.releaseOfd(ep)
      } finally {
        childReadB.close()
      }
    } finally {
      readA.close()
      readB.close()
      writer.close()
      controller.dispose()
    }
  })
})
