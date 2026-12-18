import { afterEach, describe, expect, test } from "bun:test"
import { EACCES as WASI_EACCES } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { MemfdFlag, MMAP_SHARED_PAGE_BYTES } from "../core/wasi/memfd-seals.js"
import { OpenAccess } from "../core/open-access.js"
import { Errno } from "../vfs/errno.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsEngine } from "../vfs/engine.js"
import { ROOT_CALLER, type ContextKey } from "../vfs/types.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js"
import {
  guestMemfdCreate,
  guestMmapSharedAttach,
  guestMmapSharedDetach,
} from "../vfs/transport/guest-client-shared.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  SharedMemoryLedger,
  type ProcessPlan,
} from "../memory/reservations.js"
import { ProducerMemoryRegistry } from "../vfs/worker/producer-memory-host.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { threadCopy } from "./fixtures/thread-copy.js"
import { ProcessErrno } from "../proc/types.js"
import { expectVfsErrno } from "./fixtures/shared-mmap-harness.js"
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js"
import { TestVfs } from "./vfs-test-fs.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

async function preadBytes(
  guest: VfsGuestClient,
  fd: number,
  offset: bigint,
  len: number,
): Promise<Uint8Array> {
  const buf = new Uint8Array(len)
  const n = await guest.read(fd, buf, offset)
  return buf.subarray(0, n)
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn().catch(() => {})
  }
})

async function createShmFixture(
  options: {
    readonly tmpfsBudgetBytes?: number
    readonly producerPages?: number
  } = {},
) {
  const budget = new TmpfsBudget(options.tmpfsBudgetBytes ?? 2 * 1024 * 1024)
  const rootTmpfs = new TmpfsDriver({ volumeId: "shm-root", budget })
  const engine = new VfsEngine({ tmpfsBudget: budget })
  await engine.mount({ at: "/", driver: rootTmpfs, type: "tmpfs" })

  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const registry = new ProducerMemoryRegistry()
  const detachEvents: Array<{ readonly contextKey: ContextKey; readonly attachSeq: number }> = []

  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    sharedMappingHost: {
      requestProducerMemory: async (contextKey) => registry.handleRequest(contextKey),
      notifyProducerMemoryDetached: (contextKey, attachSeq) => {
        detachEvents.push({ contextKey, attachSeq })
        registry.handleDetached(contextKey, attachSeq)
      },
    },
  })

  const ports: MessagePort[] = []
  const guests: VfsGuestClient[] = []
  let nextContext = 1

  const addProducer = (maxPages = options.producerPages ?? 8, copyControl?: SharedArrayBuffer) => {
    const contextKey = nextContext++ as ContextKey
    const owner = { directory: "mmap-test", pid: contextKey, generation: 1 }
    const backing = reservations.sharedGuests.create({
      owner,
      initialPages: pages(maxPages),
      actualMaximumPages: pages(maxPages),
      sourceMaximumPages: pages(maxPages),
    })
    const alias = backing.alias(1)
    const plan: ProcessPlan = {
      pid: contextKey,
      executable: "mmap-shared-test",
      guest: { kind: "shared-alias", alias, owner },
      group: "none",
      controls: true,
      connection: true,
    }
    const ticket = reservations.admit(plan)
    ticket.launched()
    const { memory } = alias.transfer()
    registry.register(contextKey, memory, backing, copyControl)

    const lane = supervisor.admitLane()
    const ch = new MessageChannel()
    ports.push(ch.port1, ch.port2)
    const caller = { ...ROOT_CALLER, contextKey }
    dispatcher.attachLane(lane.view, ch.port1, { caller })
    const guest = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane.ownerEpoch,
      caller,
    })
    guests.push(guest)
    return {
      contextKey,
      backing,
      alias,
      memory,
      bytes: new Uint8Array(memory.buffer),
      guest,
    }
  }

  cleanups.push(async () => {
    for (const g of guests) g.close()
    await dispatcher.close()
    for (const p of ports) p.close()
    reservations.dispose()
  })

  return { engine, budget, dispatcher, reservations, registry, detachEvents, addProducer }
}

describe("MAP_SHARED single-active-mapping copy-on-grow and retirement", () => {
  test("a writable external mapper excludes copying through its exact detach receipt", async () => {
    const { main, copy } = threadCopy()
    const { addProducer, registry } = await createShmFixture()
    const producer = addProducer(4, main.copyControl)
    const fd = await guestMemfdCreate(producer.guest, "external-writer")
    await producer.guest.ftruncate(fd, BigInt(MMAP_SHARED_PAGE_BYTES))
    const mapping = await guestMmapSharedAttach(producer.guest, fd, 0, MMAP_SHARED_PAGE_BYTES)
    registry.handleDetached(producer.contextKey, 999)
    await expect(copy(async () => producer.bytes[0])).rejects.toMatchObject({
      errno: ProcessErrno.AGAIN,
    })
    await producer.guest.write(fd, new Uint8Array([17]), 0n)
    expect(producer.bytes[0]).toBe(17)
    await guestMmapSharedDetach(producer.guest, mapping)
    await copy(async () => {
      expect(registry.handleRequest(producer.contextKey)).toBeUndefined()
    })
    const next = await guestMmapSharedAttach(producer.guest, fd, 0, MMAP_SHARED_PAGE_BYTES)
    await guestMmapSharedDetach(producer.guest, next)
    await producer.guest.closeFd(fd)
  })

  test("a file is a shared mapping or a named semaphore, never both", async () => {
    const { addProducer } = await createShmFixture()
    const { guest } = addProducer()
    const fd = await guestMemfdCreate(guest, "sem-or-map")
    await guest.ftruncate(fd, BigInt(MMAP_SHARED_PAGE_BYTES))
    const attach = () => guest.invokeAsync(VfsOpcode.SEM_ATTACH, 0, BigInt(fd), 0n, 0n)

    const mapping = await guestMmapSharedAttach(guest, fd, 0, MMAP_SHARED_PAGE_BYTES)
    expect((await attach()).errno).toBe(Errno.EBUSY)
    await guestMmapSharedDetach(guest, mapping)

    const semaphore = await attach()
    expect(semaphore.errno).toBe(0)
    await expectVfsErrno(guestMmapSharedAttach(guest, fd, 0, MMAP_SHARED_PAGE_BYTES), Errno.EBUSY)
    await guest.invokeAsync(VfsOpcode.SEM_DETACH, 0, semaphore.res, 0n, 0n)
    const next = await guestMmapSharedAttach(guest, fd, 0, MMAP_SHARED_PAGE_BYTES)
    await guestMmapSharedDetach(guest, next)
  })

  test("direct linear-memory stores are visible to VFS reads even after sender closes fd", async () => {
    const { addProducer } = await createShmFixture()
    const p1 = addProducer()
    const p2 = addProducer()

    const fd1 = await p1.guest.open("/shared-frame.bin", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await p1.guest.ftruncate(fd1, 4096n)
    const mapId = await guestMmapSharedAttach(p1.guest, fd1, 0, MMAP_SHARED_PAGE_BYTES, 0n)

    // Sender closes its FD while mapping stays live.
    await p1.guest.closeFd(fd1)

    // Direct stores into producer linear memory are immediately visible to another reader.
    const msg = enc.encode("direct-store-visible-after-close")
    p1.bytes.set(msg, 128)

    const fd2 = await p2.guest.open("/shared-frame.bin", { access: OpenAccess.READ })
    const observed = await preadBytes(p2.guest, fd2, 128n, msg.byteLength)
    expect(dec.decode(observed)).toBe("direct-store-visible-after-close")

    // Detach copies live bytes back into ordinary tmpfs; reader still sees them!
    await guestMmapSharedDetach(p1.guest, mapId)
    p1.bytes.fill(0, 0, MMAP_SHARED_PAGE_BYTES)
    const afterDetach = await preadBytes(p2.guest, fd2, 128n, msg.byteLength)
    expect(dec.decode(afterDetach)).toBe("direct-store-visible-after-close")
    await p2.guest.closeFd(fd2)
  })

  test("copy-on-grow works in both orders (truncate-then-remap and remap-larger-than-file) and supersedes old id", async () => {
    const { addProducer } = await createShmFixture({ producerPages: 8 })
    const p1 = addProducer(8)

    const fd = await guestMemfdCreate(p1.guest, "grow-both", MemfdFlag.ALLOW_SEALING)
    await p1.guest.ftruncate(fd, 4096n)
    const map1 = await guestMmapSharedAttach(p1.guest, fd, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    p1.bytes.set(enc.encode("prefix-v1"), 0)

    // Order A: truncate larger (70 KiB > 64 KiB) then remap to 128 KiB at addr 64 KiB.
    await p1.guest.ftruncate(fd, 70n * 1024n)
    await p1.guest.write(fd, enc.encode("tail-beyond-64k"), 66n * 1024n)

    const addr2 = MMAP_SHARED_PAGE_BYTES
    const len2 = 2 * MMAP_SHARED_PAGE_BYTES
    const map2 = await guestMmapSharedAttach(p1.guest, fd, addr2, len2, 0n)
    expect(map2).not.toBe(map1)

    // New mapping contains BOTH the live mapped prefix AND the extended tmpfs tail!
    expect(dec.decode(p1.bytes.subarray(addr2, addr2 + 9))).toBe("prefix-v1")
    expect(dec.decode(p1.bytes.subarray(addr2 + 66 * 1024, addr2 + 66 * 1024 + 15))).toBe(
      "tail-beyond-64k",
    )

    // Old mapping is superseded: mutating old region + detaching old ID does NOT overwrite new!
    p1.bytes.set(enc.encode("STALE-OLD"), 0)
    await guestMmapSharedDetach(p1.guest, map1)
    expect(dec.decode(await preadBytes(p1.guest, fd, 0n, 9))).toBe("prefix-v1")

    // Order B: remap larger than current file size (192 KiB > 70 KiB), then write into grown bytes.
    const addr3 = 3 * MMAP_SHARED_PAGE_BYTES
    const len3 = 3 * MMAP_SHARED_PAGE_BYTES
    const map3 = await guestMmapSharedAttach(p1.guest, fd, addr3, len3, 0n)
    expect(dec.decode(p1.bytes.subarray(addr3, addr3 + 9))).toBe("prefix-v1")
    // Remainder beyond 70 KiB is zero-filled.
    expect(p1.bytes[addr3 + 128 * 1024]).toBe(0)

    await p1.guest.ftruncate(fd, 150n * 1024n)
    p1.bytes.set(enc.encode("grown-in-order-b"), addr3 + 140 * 1024)
    expect(dec.decode(await preadBytes(p1.guest, fd, 140n * 1024n, 16))).toBe("grown-in-order-b")

    await guestMmapSharedDetach(p1.guest, map2)
    await guestMmapSharedDetach(p1.guest, map3)
    await p1.guest.closeFd(fd)
  })

  test("failed growth rollback leaves old mapping intact under ENOSPC and OOB addr", async () => {
    // Tight budget: 192 KiB fits initial 64 KiB + inode overhead, NOT concurrent 64 KiB + 192 KiB.
    const { addProducer } = await createShmFixture({
      tmpfsBudgetBytes: 192 * 1024,
      producerPages: 8,
    })
    const p1 = addProducer(8)

    const fd = await guestMemfdCreate(p1.guest, "rollback", MemfdFlag.ALLOW_SEALING)
    await p1.guest.ftruncate(fd, 4096n)
    const map1 = await guestMmapSharedAttach(p1.guest, fd, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    p1.bytes.set(enc.encode("intact-v1"), 0)

    // Attempt copy-on-grow that exceeds tmpfs budget when old + new are charged concurrently -> ENOSPC.
    await expectVfsErrno(
      guestMmapSharedAttach(p1.guest, fd, MMAP_SHARED_PAGE_BYTES, 3 * MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.ENOSPC,
    )

    // Attempt copy-on-grow past producer linear memory -> EINVAL.
    await expectVfsErrno(
      guestMmapSharedAttach(
        p1.guest,
        fd,
        7 * MMAP_SHARED_PAGE_BYTES,
        2 * MMAP_SHARED_PAGE_BYTES,
        0n,
      ),
      Errno.EINVAL,
    )

    // Old mapping is completely intact and still authoritative!
    expect(dec.decode(await preadBytes(p1.guest, fd, 0n, 9))).toBe("intact-v1")
    p1.bytes.set(enc.encode("still-live"), 16)
    expect(dec.decode(await preadBytes(p1.guest, fd, 16n, 10))).toBe("still-live")

    await guestMmapSharedDetach(p1.guest, map1)
    await p1.guest.closeFd(fd)
  })

  test("rejects overlapping heap ranges, independent cross-producer aliases, and zeroes shrunk ranges", async () => {
    const { addProducer } = await createShmFixture()
    const p1 = addProducer()
    const p2 = addProducer()

    const fdA = await p1.guest.open("/file-a", { access: OpenAccess.READWRITE, create: true })
    const fdB = await p1.guest.open("/file-b", { access: OpenAccess.READWRITE, create: true })
    await p1.guest.ftruncate(fdA, 4096n)
    await p1.guest.ftruncate(fdB, 4096n)

    const mapA = await guestMmapSharedAttach(p1.guest, fdA, 0, MMAP_SHARED_PAGE_BYTES, 0n)

    // Overlapping heap range for another inode -> EINVAL.
    await expectVfsErrno(
      guestMmapSharedAttach(p1.guest, fdB, 0, MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.EINVAL,
    )

    // Independent alias from a second producer on the same inode -> ENOTSUP.
    const fdA2 = await p2.guest.open("/file-a", { access: OpenAccess.READWRITE })
    await expectVfsErrno(
      guestMmapSharedAttach(p2.guest, fdA2, 0, MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.ENOTSUP,
    )
    await p2.guest.closeFd(fdA2)

    // Truncate shrink zeroes the shrunk region in the active mapping!
    p1.bytes.fill(0xab, 0, 4096)
    await p1.guest.ftruncate(fdA, 1024n)
    expect(p1.bytes[1023]).toBe(0xab)
    expect(p1.bytes[1024]).toBe(0)
    expect(p1.bytes[4095]).toBe(0)

    await guestMmapSharedDetach(p1.guest, mapA)
    await p1.guest.closeFd(fdA)
    await p1.guest.closeFd(fdB)
  })

  test("producer death or exec copies live bytes into tmpfs for surviving FD, drops SAB ref, and retires ledger", async () => {
    const { dispatcher, reservations, detachEvents, addProducer } = await createShmFixture()
    const p1 = addProducer(4)
    const p2 = addProducer(4)

    const fd1 = await p1.guest.open("/surviving-frame", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await p1.guest.ftruncate(fd1, 2048n)
    await guestMmapSharedAttach(p1.guest, fd1, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    p1.bytes.set(enc.encode("survives-producer-death"), 64)

    // Consumer retains open FD before producer dies/execs.
    const fd2 = await p2.guest.open("/surviving-frame", { access: OpenAccess.READ })

    // Simulate producer exec/death: seal backing, physically stop Worker, then detach VFS producer memory.
    p1.backing.seal("exec")
    await p1.alias.stop({ idle: () => {}, terminate: () => {}, cleanup: () => {} })
    // Backing still has waffle-fs mapped before detachProducerMemory!
    expect(p1.backing.retire()).toEqual({ kind: "pending" })

    const fenceP1 = p1.backing.fence({ kind: "images", revoked: Promise.resolve() })
    await dispatcher.detachProducerMemory(p1.contextKey)
    expect(detachEvents.some((ev) => ev.contextKey === p1.contextKey)).toBe(true)

    // Backing now passes the fence and retires cleanly!
    await fenceP1
    expect(p1.backing.retire()).toEqual({ kind: "awaiting-collection" })

    // Even after zeroing p1's former buffer, surviving FD still reads the copied-out bytes!
    p1.bytes.fill(0)
    const read = await preadBytes(p2.guest, fd2, 64n, 23)
    expect(dec.decode(read)).toBe("survives-producer-death")
    await p2.guest.closeFd(fd2)

    // Retire p2 cleanly too.
    p2.backing.seal("exit")
    await p2.alias.stop({ idle: () => {}, terminate: () => {}, cleanup: () => {} })
    await dispatcher.detachProducerMemory(p2.contextKey)
    await p2.backing.fence({ kind: "images", revoked: Promise.resolve() })
    expect(p2.backing.retire()).toEqual({ kind: "awaiting-collection" })
    expect(reservations.snapshot().sharedGuests.every((g) => g.mappers.active === 0)).toBe(true)
  })

  test("retains mount ref across FD close so unmount returns EBUSY and lazy detach keeps driver alive until munmap or retirement", async () => {
    const { engine, budget, dispatcher, reservations, detachEvents, addProducer } =
      await createShmFixture()
    const p1 = addProducer(4)
    const p2 = addProducer(4)

    await p1.guest.mkdir("/shm")
    const budgetBeforeShm = budget.used
    const shmDriver = new TmpfsDriver({ volumeId: "shm-sub", budget })
    const shmMount = await engine.mount({ at: "/shm", driver: shmDriver, type: "tmpfs" })

    const fd1 = await p1.guest.open("/shm/surface.bin", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await p1.guest.ftruncate(fd1, 4096n)
    const mapId = await guestMmapSharedAttach(p1.guest, fd1, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    // Close the only FD on /shm while MAP_SHARED stays active.
    await p1.guest.closeFd(fd1)

    // Non-detached unmount must fail EBUSY even though zero FDs remain open.
    await expectVfsErrno(engine.unmount(shmMount.id), Errno.EBUSY)

    // Lazy detach unlinks /shm from namespace while keeping TmpfsDriver alive for the mapping.
    await engine.unmount(shmMount.id, { detach: true })
    p1.bytes.set(enc.encode("still-mapped-after-lazy-unmount"), 32)

    // Clean munmap succeeds, drops TmpfsDriver once mount ref hits 0, and reclaims all budget!
    await guestMmapSharedDetach(p1.guest, mapId)
    expect(budget.used).toBe(budgetBeforeShm)
    expect(detachEvents.some((ev) => ev.contextKey === p1.contextKey)).toBe(true)
    expect(p1.backing.retire()).toEqual({ kind: "pending" })

    // Second sub-mount: lazy detach followed by producer retirement (without explicit munmap).
    const shm2Driver = new TmpfsDriver({ volumeId: "shm-sub-2", budget })
    const shm2Mount = await engine.mount({ at: "/shm", driver: shm2Driver, type: "tmpfs" })
    const fd2 = await p2.guest.open("/shm/retire.bin", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await p2.guest.ftruncate(fd2, 4096n)
    await guestMmapSharedAttach(p2.guest, fd2, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    await p2.guest.closeFd(fd2)

    await expectVfsErrno(engine.unmount(shm2Mount.id), Errno.EBUSY)
    await engine.unmount(shm2Mount.id, { detach: true })

    p2.backing.seal("exit")
    await p2.alias.stop({ idle: () => {}, terminate: () => {}, cleanup: () => {} })
    const fenceP2 = p2.backing.fence({ kind: "images", revoked: Promise.resolve() })
    await dispatcher.detachProducerMemory(p2.contextKey)
    await fenceP2

    expect(budget.used).toBe(budgetBeforeShm)
    expect(p2.backing.retire()).toEqual({ kind: "awaiting-collection" })
    expect(reservations.snapshot().sharedGuests.every((g) => g.mappers.active === 0)).toBe(true)

    p1.backing.seal("exit")
    await p1.alias.stop({ idle: () => {}, terminate: () => {}, cleanup: () => {} })
    await dispatcher.detachProducerMemory(p1.contextKey)
    await p1.backing.fence({ kind: "images", revoked: Promise.resolve() })
    expect(p1.backing.retire()).toEqual({ kind: "awaiting-collection" })

    // Even if a backing driver's inodes vanish unexpectedly before detach/retire, reserved budget,
    // mount refs, and producer memory still release cleanly without stranding in Debt.
    const p3 = addProducer(4)
    const shm3Driver = new TmpfsDriver({ volumeId: "shm-sub-3", budget })
    const shm3Mount = await engine.mount({ at: "/shm", driver: shm3Driver, type: "tmpfs" })
    const fd3 = await p3.guest.open("/shm/vanished.bin", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await p3.guest.ftruncate(fd3, 4096n)
    await guestMmapSharedAttach(p3.guest, fd3, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    await p3.guest.closeFd(fd3)
    await shm3Driver.release()
    p3.backing.seal("exit")
    await p3.alias.stop({ idle: () => {}, terminate: () => {}, cleanup: () => {} })
    const fenceP3 = p3.backing.fence({ kind: "images", revoked: Promise.resolve() })
    await dispatcher.detachProducerMemory(p3.contextKey)
    await fenceP3
    expect(p3.backing.retire()).toEqual({ kind: "awaiting-collection" })
    await engine.unmount(shm3Mount.id)
    expect(budget.used).toBe(budgetBeforeShm)
    expect(reservations.snapshot().sharedGuests.every((g) => g.mappers.active === 0)).toBe(true)
  })

  test("rejects O_WRONLY and O_RDONLY descriptors with EACCES on both VFS opcode and WASI import paths without leaking contents", async () => {
    // 1. VFS opcode path (handleMmapSharedAttach)
    const { addProducer } = await createShmFixture()
    const p1 = addProducer(4)

    const seedFd = await p1.guest.open("/secret.bin", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await p1.guest.write(seedFd, enc.encode("top-secret-bytes"), 0n)
    await p1.guest.closeFd(seedFd)

    const wrOnlyFd = await p1.guest.open("/secret.bin", { access: OpenAccess.WRITE })
    p1.bytes.fill(0x55, 0, 64)
    await expectVfsErrno(
      guestMmapSharedAttach(p1.guest, wrOnlyFd, 0, MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.EACCES,
    )
    // Existing file bytes must NOT have been copied into producer linear memory.
    expect(p1.bytes.subarray(0, 16)).toEqual(new Uint8Array(16).fill(0x55))
    await p1.guest.closeFd(wrOnlyFd)

    const rdOnlyFd = await p1.guest.open("/secret.bin", { access: OpenAccess.READ })
    await expectVfsErrno(
      guestMmapSharedAttach(p1.guest, rdOnlyFd, 0, MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.EACCES,
    )
    await p1.guest.closeFd(rdOnlyFd)

    // 2. WASI runtime_fs.mmap_shared_attach import path (libc-profile)
    const mmapModule = guestModule("runtime_fs", [
      { name: "mmap_shared_attach", parameters: ["i32", "i32", "i32", "i64", "i32"] },
    ])
    const fs = new TestVfs()
    fs.writeFile("/secret.bin", enc.encode("top-secret-bytes"))
    let attachCalls = 0
    fs.mmapSharedAttach = () => {
      attachCalls++
      return 77
    }
    const { wasi, memory, openRaw, close } = createPathOpenHost(fs)
    try {
      installLibcProfile(wasi)
      const guest = new WebAssembly.Instance(mmapModule, wasi.imports(mmapModule))
      const attachImport = guestFunction(guest, "mmap_shared_attach")
      const outPtr = 256
      const wrOnly = openRaw(3, "secret.bin", { base: RIGHT_FD_WRITE })
      expect(wrOnly.errno).toBe(0)
      expect(attachImport(wrOnly.fd, 0, MMAP_SHARED_PAGE_BYTES, 0n, outPtr)).toBe(WASI_EACCES)
      expect(attachCalls).toBe(0)
      expect(close(wrOnly.fd)).toBe(0)

      const rdOnly = openRaw(3, "secret.bin", { base: RIGHT_FD_READ })
      expect(rdOnly.errno).toBe(0)
      expect(attachImport(rdOnly.fd, 0, MMAP_SHARED_PAGE_BYTES, 0n, outPtr)).toBe(WASI_EACCES)
      expect(attachCalls).toBe(0)
      expect(close(rdOnly.fd)).toBe(0)

      const rw = openRaw(3, "secret.bin", { base: RIGHT_FD_READ | RIGHT_FD_WRITE })
      expect(rw.errno).toBe(0)
      expect(attachImport(rw.fd, 0, MMAP_SHARED_PAGE_BYTES, 0n, outPtr)).toBe(0)
      expect(attachCalls).toBe(1)
      expect(new DataView(memory.buffer).getUint32(outPtr, true)).toBe(77)
      expect(close(rw.fd)).toBe(0)
    } finally {
      wasi.descriptors.dispose()
      fs.close()
    }
  })
})
