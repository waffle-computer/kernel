import { expect, test } from "bun:test"
import { EBADF, ECANCELED, EIO, ENOBUFS, ENOTSUP } from "../core/control/errno.js"
import { FilesystemError } from "../core/filesystem.js"
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js"
import {
  bindLocal,
  type LocalSocketEvent,
  type LocalSocketRequest,
} from "../browser/net/local-listener.js"
import { NetNamespace } from "../browser/net/namespace.js"
import { SocketCallResult, SocketState } from "../browser/net/net-constants.js"
import { NET_SCM_MAX_FD } from "../browser/net/socket-lane-layout.js"
import { TransferLedger } from "../browser/net/socket-rights.js"
import type { SocketKernelBridge } from "../browser/net/socket-router-helpers.js"
import type { SocketOpServices } from "../browser/net/socket-router-lane.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"

const FULL_OWNER_BATCHES = 4
const RUNTIME_OWNER_COUNT = 4

function unusedRpc(): Promise<never> {
  return Promise.reject(new Error("unexpected fs rpc"))
}

function createStubBridge(overrides: Partial<SocketKernelBridge> = {}): SocketKernelBridge {
  return {
    socketCredentials: unusedRpc,
    openTransferFile: async () => "handle-1",
    createTransferMemfd: async () => "memfd-1",
    retainTransferFile: unusedRpc,
    closeReadFileHandle: async () => {},
    createTransferPipe: unusedRpc,
    transferPipe: unusedRpc,
    cancelTransferPipe: unusedRpc,
    bindLocalSocket: async (params) => ({
      rootIno: 1,
      mountKey: 1,
      ino: 1,
      rollbackId: 1,
      canonicalPath: `/${params.name}`,
    }),
    retainTransferFds: async () => {},
    releaseTransferFds: async () => {},
    installReceivedFds: async () => ({ handles: [], slots: [] }),
    cancelReceivedFds: async () => {},
    readTransferFile: unusedRpc,
    closeTransferHandle: async () => {},
    getProcessContext: unusedRpc,
    installSocketFds: unusedRpc,
    reserveSocketSlot: unusedRpc,
    commitSocketSlot: unusedRpc,
    cancelSocketSlot: unusedRpc,
    cancelWorkerSocketReservations: unusedRpc,
    bindProcessSocketPath: unusedRpc,
    commitSocketPath: unusedRpc,
    rollbackSocketPath: async () => {},
    connectProcessSocketPath: unusedRpc,
    registerPinTable: unusedRpc,
    unregisterPinTable: unusedRpc,
    onKernelStopped: () => () => false,
    onSocketLastFdClosed: () => () => {},
    onSocketLastRefDrop: () => () => {},
    ...overrides,
  }
}

async function createUnixPair(): Promise<{
  readonly ns: NetNamespace
  readonly sockets: KernelSocketTable
  readonly tx: KernelSocketEndpoint
  readonly rx: KernelSocketEndpoint
}> {
  const ns = await NetNamespace.create()
  const sockets = new KernelSocketTable(ns)
  const pair = sockets.createSocketPair(NetDomain.UNIX, NetType.STREAM, NetProtocol.DEFAULT)
  if ("error" in pair) throw new Error(`socketpair failed: ${pair.error}`)
  return { ns, sockets, tx: pair[0], rx: pair[1] }
}

class FaultingLedger extends TransferLedger {
  onSend?: (...args: Parameters<TransferLedger["send"]>) => ReturnType<TransferLedger["send"]>

  sendBase(...args: Parameters<TransferLedger["send"]>) {
    return super.send(...args)
  }

  override send(...args: Parameters<TransferLedger["send"]>) {
    if (this.onSend) return this.onSend(...args)
    return super.send(...args)
  }
}

interface LocalServiceFixture {
  readonly ns: NetNamespace
  readonly sockets: KernelSocketTable
  readonly ledger: FaultingLedger
  readonly listener: Awaited<ReturnType<typeof bindLocal>>
  readonly peer: KernelSocketEndpoint
  readonly client: number
  readonly handle: string
  readonly events: LocalSocketEvent[]
  post(req: LocalSocketRequest): void
  waitForReply(id: number): Promise<Extract<LocalSocketEvent, { op: "reply" }>>
  repliesFor(id: number): Extract<LocalSocketEvent, { op: "reply" }>[]
  dispose(): Promise<void>
}

async function createLocalServiceFixture(
  overrides: Partial<SocketKernelBridge> = {},
): Promise<LocalServiceFixture> {
  const ns = await NetNamespace.create()
  const sockets = new KernelSocketTable(ns)
  const fs = createStubBridge(overrides)
  const ledger = new FaultingLedger(fs)
  const services: SocketOpServices = {
    rights: ledger,
    sockets,
    fs,
    claim: () => ({ error: ECANCELED }),
  }
  const listener = await bindLocal(services, {
    directory: 1,
    name: "svc",
    credentials: { pid: 10, uid: 1000, gid: 1000 },
  })

  const events: LocalSocketEvent[] = []
  const waiters: Array<() => void> = []
  listener.port.onmessage = (event: MessageEvent<LocalSocketEvent>) => {
    events.push(event.data)
    const wake = waiters.splice(0)
    for (const fn of wake) fn()
  }

  const waitForEvent = async <T extends LocalSocketEvent>(
    predicate: (event: LocalSocketEvent) => event is T,
  ): Promise<T> => {
    for (;;) {
      const found = events.find(predicate)
      if (found) return found
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
      })
    }
  }

  const peer = sockets.createSocket(NetDomain.UNIX, NetType.STREAM, NetProtocol.DEFAULT)
  if ("error" in peer) throw new Error(`createSocket failed: ${peer.error}`)
  peer.localCredentials = { pid: 20, uid: 1000, gid: 1000 }
  const connected = sockets.connectUnixPath(peer, { rootIno: 1, mountKey: 1, ino: 1 }, "/svc")
  if (connected.kind !== SocketState.Connected) {
    throw new Error(`connectUnixPath failed: ${connected.kind}`)
  }

  const accepted = await waitForEvent(
    (event): event is Extract<LocalSocketEvent, { op: "accepted" }> => event.op === "accepted",
  )
  const handle = await listener.openFile(1, "file")

  return {
    ns,
    sockets,
    ledger,
    listener,
    peer,
    client: accepted.client,
    handle,
    events,
    post: (req) => listener.port.postMessage(req),
    waitForReply: (id) =>
      waitForEvent(
        (event): event is Extract<LocalSocketEvent, { op: "reply" }> =>
          event.op === "reply" && event.id === id,
      ),
    repliesFor: (id) =>
      events.filter(
        (event): event is Extract<LocalSocketEvent, { op: "reply" }> =>
          event.op === "reply" && event.id === id,
      ),
    dispose: async () => {
      listener.port.close()
      await listener.close()
      sockets.dispose()
      ns.dispose()
    },
  }
}

async function fillOwnerQuota(
  ledger: TransferLedger,
  tx: KernelSocketEndpoint,
  payload: Uint8Array,
  handles: readonly string[],
  owner: number,
): Promise<void> {
  for (let i = 0; i < FULL_OWNER_BATCHES; i++) {
    const res = await ledger.send(tx, payload, { handles }, () => 0, owner)
    expect(res).toEqual({ kind: SocketCallResult.Sent, count: 1 })
  }
}

test("TransferLedger.release faulting on fs.releaseTransferFds frees quota and keeps subsequent retain/drain clean", async () => {
  const { ns, sockets, tx, rx } = await createUnixPair()
  let failReleases = true
  let releaseCalls = 0
  const fs = createStubBridge({
    async releaseTransferFds() {
      releaseCalls++
      if (failReleases) throw new Error("waffle-fs transport fault")
    },
  })
  const ledger = new TransferLedger(fs)
  const maxHandles = Array.from({ length: NET_SCM_MAX_FD }, (_, i) => `h-${i}`)
  const payload = Uint8Array.of(1)

  try {
    for (let owner = 1; owner <= RUNTIME_OWNER_COUNT; owner++) {
      await fillOwnerQuota(ledger, tx, payload, maxHandles, owner)
      expect(await ledger.send(tx, payload, { handles: maxHandles }, () => 0, owner)).toEqual({
        kind: SocketCallResult.Error,
        errno: ENOBUFS,
      })
    }
    // Runtime total is also full (4 * 1024 = 4096): a distinct owner must be rejected.
    expect(await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 99)).toEqual({
      kind: SocketCallResult.Error,
      errno: ENOBUFS,
    })

    // Trigger release of all queued batches while fs.releaseTransferFds faults.
    rx.rights!.clear()
    await ledger.drain()
    expect(releaseCalls).toBe(RUNTIME_OWNER_COUNT * FULL_OWNER_BATCHES)

    // Neither per-owner nor runtime quota may be leaked, and drain() must not hold a rejected promise.
    failReleases = false
    await fillOwnerQuota(ledger, tx, payload, maxHandles, 1)
    expect(await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 99)).toEqual({
      kind: SocketCallResult.Sent,
      count: 1,
    })

    // Faulting during drain() itself must also settle cleanly and clear remaining quota.
    failReleases = true
    await ledger.drain()
    expect(await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 1)).toEqual({
      kind: SocketCallResult.Sent,
      count: 1,
    })
    await ledger.drain()
  } finally {
    sockets.dispose()
    ns.dispose()
  }
})

test("TransferLedger.drain settles cleanly when an in-flight releaseTransferFds faults concurrently", async () => {
  const { ns, sockets, tx, rx } = await createUnixPair()
  const releaseStarted = Promise.withResolvers<void>()
  const releaseGate = Promise.withResolvers<void>()
  const fs = createStubBridge({
    async releaseTransferFds() {
      releaseStarted.resolve()
      await releaseGate.promise
      throw new Error("late transport fault")
    },
  })
  const ledger = new TransferLedger(fs)
  const maxHandles = Array.from({ length: NET_SCM_MAX_FD }, (_, i) => `h-${i}`)
  const payload = Uint8Array.of(1)

  try {
    expect(await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 1)).toEqual({
      kind: SocketCallResult.Sent,
      count: 1,
    })
    rx.rights!.clear()
    await releaseStarted.promise
    const draining = ledger.drain()
    releaseGate.resolve()
    await draining
    for (let i = 0; i < FULL_OWNER_BATCHES; i++) {
      expect(await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 1)).toEqual({
        kind: SocketCallResult.Sent,
        count: 1,
      })
    }
    await ledger.drain()
  } finally {
    releaseGate.resolve()
    sockets.dispose()
    ns.dispose()
  }
})

test("TransferLedger.retain rollback suppresses releaseTransferFds transport errors without masking original errno or leaking quota", async () => {
  const { ns, sockets, tx } = await createUnixPair()
  let failRetain = true
  let releaseCalls = 0
  const fs = createStubBridge({
    async retainTransferFds() {
      if (failRetain) throw new VfsErrnoError(Errno.ENOTSUP, "not transferable")
    },
    async releaseTransferFds() {
      releaseCalls++
      throw new Error("waffle-fs disconnected during rollback")
    },
  })
  const ledger = new TransferLedger(fs)
  const maxHandles = Array.from({ length: NET_SCM_MAX_FD }, (_, i) => `h-${i}`)
  const payload = Uint8Array.of(7)

  try {
    for (let i = 0; i < FULL_OWNER_BATCHES + 1; i++) {
      const res = await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 42)
      expect(res).toEqual({ kind: SocketCallResult.Error, errno: ENOTSUP })
    }
    expect(releaseCalls).toBe(FULL_OWNER_BATCHES + 1)
    await ledger.drain()

    failRetain = false
    for (let i = 0; i < FULL_OWNER_BATCHES; i++) {
      const res = await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 42)
      expect(res).toEqual({ kind: SocketCallResult.Sent, count: 1 })
    }
    await ledger.drain()
  } finally {
    sockets.dispose()
    ns.dispose()
  }
})

test("TransferLedger.send rollback on unqueued send suppresses releaseTransferFds faults without masking SendResult or leaking quota", async () => {
  const { ns, sockets, tx } = await createUnixPair()
  let releaseCalls = 0
  const fs = createStubBridge({
    async releaseTransferFds() {
      releaseCalls++
      throw new Error("waffle-fs fault on send rollback")
    },
  })
  const ledger = new TransferLedger(fs)
  const maxHandles = Array.from({ length: NET_SCM_MAX_FD }, (_, i) => `h-${i}`)
  const payload = Uint8Array.of(9)

  try {
    for (let i = 0; i < FULL_OWNER_BATCHES + 1; i++) {
      const res = await ledger.send(tx, payload, { handles: maxHandles }, () => ECANCELED, 7)
      expect(res).toEqual({ kind: SocketCallResult.Error, errno: ECANCELED })
    }
    expect(releaseCalls).toBe(FULL_OWNER_BATCHES + 1)
    await ledger.drain()

    for (let i = 0; i < FULL_OWNER_BATCHES; i++) {
      const res = await ledger.send(tx, payload, { handles: maxHandles }, () => 0, 7)
      expect(res).toEqual({ kind: SocketCallResult.Sent, count: 1 })
    }
    await ledger.drain()
  } finally {
    sockets.dispose()
    ns.dispose()
  }
})

test("LocalService.send throwing during async send clears client.send, never wedges subsequent sends with EAGAIN, and replies once", async () => {
  const fixture = await createLocalServiceFixture()
  try {
    let attempts = 0
    fixture.ledger.onSend = async () => {
      attempts++
      throw new FilesystemError(EIO)
    }

    fixture.post({
      op: "send",
      id: 1,
      client: fixture.client,
      data: Uint8Array.of(1),
      handles: [fixture.handle],
    })
    expect(await fixture.waitForReply(1)).toEqual({ op: "reply", id: 1, errno: EIO })

    // Trigger endpoint state change; a cleared client.send must not retry or emit a second reply.
    fixture.peer.writeBytes(Uint8Array.of(99))
    await Bun.sleep(10)
    expect(attempts).toBe(1)
    expect(fixture.repliesFor(1)).toHaveLength(1)

    // Subsequent send must succeed rather than hitting a wedged EAGAIN.
    fixture.ledger.onSend = undefined
    fixture.post({
      op: "send",
      id: 2,
      client: fixture.client,
      data: Uint8Array.of(2, 3),
      handles: [fixture.handle],
    })
    expect(await fixture.waitForReply(2)).toEqual({ op: "reply", id: 2, errno: 0, count: 2 })

    // Closing the client must not emit a delayed ECANCELED for request 1.
    fixture.post({ op: "close", id: 3, client: fixture.client })
    expect(await fixture.waitForReply(3)).toEqual({ op: "reply", id: 3, errno: 0 })
    await Bun.sleep(10)
    expect(fixture.repliesFor(1)).toHaveLength(1)
    expect(fixture.repliesFor(2)).toHaveLength(1)
  } finally {
    await fixture.dispose()
  }
})

test("LocalService.send throwing with concurrent closeClient emits exactly one reply", async () => {
  const fixture = await createLocalServiceFixture()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  try {
    fixture.ledger.onSend = async () => {
      entered.resolve()
      await gate.promise
      throw new Error("waffle-fs crashed mid-send")
    }

    fixture.post({
      op: "send",
      id: 10,
      client: fixture.client,
      data: Uint8Array.of(1),
      handles: [fixture.handle],
    })
    await entered.promise

    fixture.post({ op: "close", id: 11, client: fixture.client })
    expect(await fixture.waitForReply(11)).toEqual({ op: "reply", id: 11, errno: 0 })

    gate.resolve()
    const reply = await fixture.waitForReply(10)
    expect(reply).toEqual({ op: "reply", id: 10, errno: EBADF })
    await Bun.sleep(10)
    expect(fixture.repliesFor(10)).toHaveLength(1)
  } finally {
    gate.resolve()
    await fixture.dispose()
  }
})

test("LocalService.send returning Again after concurrent closeClient emits exactly one EBADF reply and does not reschedule", async () => {
  const fixture = await createLocalServiceFixture()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let attempts = 0
  try {
    fixture.ledger.onSend = async () => {
      attempts++
      if (attempts === 1) {
        entered.resolve()
        await gate.promise
      }
      return { kind: SocketCallResult.Again }
    }

    fixture.post({
      op: "send",
      id: 20,
      client: fixture.client,
      data: Uint8Array.of(1),
      handles: [fixture.handle],
    })
    await entered.promise

    fixture.post({ op: "close", id: 21, client: fixture.client })
    expect(await fixture.waitForReply(21)).toEqual({ op: "reply", id: 21, errno: 0 })

    gate.resolve()
    const reply = await fixture.waitForReply(20)
    expect(reply).toEqual({ op: "reply", id: 20, errno: EBADF })
    await Bun.sleep(10)
    expect(attempts).toBe(1)
    expect(fixture.repliesFor(20)).toHaveLength(1)
  } finally {
    gate.resolve()
    await fixture.dispose()
  }
})

test("LocalService.closeClient cancels a parked Again send with exactly one ECANCELED reply", async () => {
  const fixture = await createLocalServiceFixture()
  const parked = Promise.withResolvers<void>()
  try {
    // Fill the peer receive buffer synchronously so the next send parks with Again.
    const serverEndpoint = fixture.sockets.get(fixture.client)!
    const chunk = new Uint8Array(65536)
    while (serverEndpoint.writeBytes(chunk).kind === SocketCallResult.Sent) {
      // keep filling until loopback window is full
    }
    expect(serverEndpoint.readiness().writable).toBe(false)

    fixture.ledger.onSend = async (...args) => {
      const res = await fixture.ledger.sendBase(...args)
      parked.resolve()
      return res
    }
    const parkedId = 100
    fixture.post({
      op: "send",
      id: parkedId,
      client: fixture.client,
      data: Uint8Array.of(1),
      handles: [fixture.handle],
    })
    await parked.promise
    await Promise.resolve()

    fixture.post({ op: "close", id: parkedId + 1, client: fixture.client })
    expect(await fixture.waitForReply(parkedId + 1)).toEqual({
      op: "reply",
      id: parkedId + 1,
      errno: 0,
    })
    expect(await fixture.waitForReply(parkedId)).toEqual({
      op: "reply",
      id: parkedId,
      errno: ECANCELED,
    })
    await Bun.sleep(10)
    expect(fixture.repliesFor(parkedId)).toHaveLength(1)
  } finally {
    parked.resolve()
    await fixture.dispose()
  }
})
