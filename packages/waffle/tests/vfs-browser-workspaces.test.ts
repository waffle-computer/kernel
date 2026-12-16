import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  FORMAT_MAJOR_V1,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
} from "../vfs/diskfs/format.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import {
  OpfsWorkspaceCatalog,
  decodeCatalogSlot,
  encodeCatalogSlot,
  readCatalogRow,
  type CatalogRow,
} from "../vfs/diskfs/workspace-catalog.js"
import { diskVolumeId } from "../vfs/diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import type { RootedFilesystem } from "../vfs/public/types.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { createBrowserCatalogStorage } from "../vfs/public/browser-workspaces.js"
import { UnsupportedFormatError } from "../vfs/worker/protocol.js"
import {
  createBrowserWorkspacesApi,
  createWorkspacesApi,
  workspaces,
  type WorkspaceCatalogStore,
  type WorkspacesApi,
} from "../workspaces.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
  type FakeLocks,
} from "./fixtures/fake-browser-storage.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let storage: FakeBrowserStorage
let locks: FakeLocks
let channels: FakeBrowserStorage["channels"]

function setPersisted(persisted: boolean | undefined): void {
  storage.setPersisted(persisted)
}

beforeEach(() => {
  storage = installFakeBrowserStorage()
  ;({ locks, channels } = storage)
})

afterEach(() => {
  storage.restore()
})

async function writeText(fs: RootedFilesystem, path: string, text: string): Promise<void> {
  const file = await fs.open(path, { access: "write", create: true, truncate: true })
  try {
    await file.write(encoder.encode(text))
  } finally {
    await file.close()
  }
}

async function readText(api: WorkspacesApi, id: string, path: string): Promise<string> {
  const session = await api.open(id, { writable: false })
  try {
    return decoder.decode((await session.filesystem.readFile(path)).bytes)
  } finally {
    await session.close()
  }
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("Expected rejection")
    },
    (error: unknown) => error,
  )
}

function expectErrno(error: unknown, errno: number): void {
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect<number>((error as VfsErrnoError).errno).toBe(errno)
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

const diskOpens = (): number =>
  storage.openedSyncHandles.filter((path) => path.startsWith(`${DISKFS_OPFS_ROOT}/`)).length

const hasVolumeDir = (id: string): boolean =>
  storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(id) ?? false

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await done()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function slotStatesFor(id: string): readonly (string | undefined)[] {
  const dir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)
  return ([0, 1] as const).map((slot) => {
    const raw = dir?.peekFile(workspaceCatalogSlotName(slot))
    if (!raw) return undefined
    const decoded = decodeCatalogSlot(raw)
    if (decoded.kind !== "valid") return undefined
    return decoded.rows.get(id)?.state
  })
}

function removalFinished(id: string): boolean {
  const states = slotStatesFor(id)
  return (
    states[0] === "deleted" &&
    states[1] === "deleted" &&
    !hasVolumeDir(id) &&
    !locks.held(`waffle-diskfs-lock-${id}`)
  )
}

/** Rewrite both catalog slots directly to simulate a page crash mid-removal. */
async function seedInterruptedRemoval(
  id: string,
  slot0Row: CatalogRow,
  slot1Row: CatalogRow,
): Promise<void> {
  // Let any background `sweepAfterCreate` scan settle on the active catalog before seeding a crash.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const dir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  const cur0 = decodeCatalogSlot(dir.peekFile(workspaceCatalogSlotName(0))!)
  const cur1 = decodeCatalogSlot(dir.peekFile(workspaceCatalogSlotName(1))!)
  let baseRows = new Map<string, CatalogRow>()
  let baseSeq = 10n
  if (cur0.kind === "valid" && cur1.kind === "valid") {
    const winner = cur0.seq >= cur1.seq ? cur0 : cur1
    baseRows = winner.rows
    baseSeq = winner.seq + 1n
  }
  const rows0 = new Map(baseRows)
  rows0.set(id, slot0Row)
  const rows1 = new Map(baseRows)
  rows1.set(id, slot1Row)
  dir.setFile(workspaceCatalogSlotName(0), encodeCatalogSlot(baseSeq, rows0))
  dir.setFile(workspaceCatalogSlotName(1), encodeCatalogSlot(baseSeq + 1n, rows1))
}

function upgradeMetaToFutureMajor(id: string): void {
  const dir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(id)!
  const meta = dir.peekFile(DISKFS_OPFS_META)!.slice()
  const env0 = decodeSuperblockSlot(meta.subarray(0, BLOCK_SIZE))
  if (env0) {
    meta.set(encodeSuperblockSlot({ ...env0, majorVersion: FORMAT_MAJOR_V1 + 1 }), 0)
  }
  if (meta.byteLength >= BLOCK_SIZE * 2) {
    const env1 = decodeSuperblockSlot(meta.subarray(BLOCK_SIZE, BLOCK_SIZE * 2))
    if (env1) {
      meta.set(encodeSuperblockSlot({ ...env1, majorVersion: FORMAT_MAJOR_V1 + 1 }), BLOCK_SIZE)
    }
  }
  dir.setFile(DISKFS_OPFS_META, meta)
}

interface Observed {
  readonly value: () => unknown
  readonly done: () => boolean
}

function observe(work: Promise<unknown>): Observed {
  let done = false
  let value: unknown
  void work.then(
    (result) => ((value = result), (done = true)),
    (error: unknown) => ((value = error), (done = true)),
  )
  return { value: () => value, done: () => done }
}

test("the workspaces entry point exports a lazy browser-backed OPFS API", async () => {
  expect(typeof createWorkspacesApi).toBe("function")
  expect(typeof createBrowserWorkspacesApi).toBe("function")
  expect(Object.keys(workspaces).toSorted()).toEqual(
    [
      "create",
      "eraseCorrupt",
      "export",
      "import",
      "inspect",
      "list",
      "open",
      "remove",
      "requestTakeover",
      "setMetadata",
    ].toSorted(),
  )
  expect(storage.openedSyncHandles).toEqual([])
  expect(channels.size).toBe(0)

  expect(await workspaces.list()).toEqual([])
  // Reading an empty origin creates no catalog directory.
  expect(storage.opfs.hasDirectory(WORKSPACE_CATALOG_DIR)).toBe(false)
})

test("create formats an OPFS volume and list/inspect read only the catalog", async () => {
  setPersisted(true)
  const api = createBrowserWorkspacesApi()
  const info = await api.create({ name: "main" })
  expect(info).toEqual({
    id: info.id,
    name: "main",
    backend: "opfs",
    format: "waffle-diskfs-v1",
    retention: "persistent",
    metadata: {},
    metadataVersion: 1,
  })
  expect(hasVolumeDir(info.id)).toBe(true)
  expectErrno(await rejection(api.create({ name: " " })), Errno.EINVAL)

  const opens = diskOpens()
  const lockRequests = locks.requested.length
  expect(await api.list()).toEqual([info])
  expect(await api.inspect(info.id)).toEqual(info)
  expectErrno(await rejection(api.inspect(crypto.randomUUID())), Errno.ENOENT)
  expect(diskOpens()).toBe(opens)
  expect(locks.requested.length).toBe(lockRequests)
})

test("retention reports unknown without persisted()", async () => {
  const info = await createBrowserWorkspacesApi().create({ name: "plain" })
  expect(info.retention).toBe("unknown")
})

test("writes persist across close and reopen in a fresh API instance", async () => {
  const api = createBrowserWorkspacesApi()
  const info = await api.create({ name: "main" })
  const session = await api.open(info.id)
  await session.filesystem.mkdir("src")
  await writeText(session.filesystem, "src/hello.txt", "hello")
  await session.close()
  await session.close()
  expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false)

  expect(await readText(createBrowserWorkspacesApi(), info.id, "src/hello.txt")).toBe("hello")
})

test("a second owner fails fast with onBusy error and waits with onBusy wait", async () => {
  const api = createBrowserWorkspacesApi()
  const { id } = await api.create({ name: "main" })
  const holder = await api.open(id)
  expectErrno(await rejection(api.open(id)), Errno.EBUSY)

  const controller = new AbortController()
  const aborted = api.open(id, { onBusy: "wait", signal: controller.signal })
  controller.abort()
  expectErrno(await rejection(aborted), Errno.EINTR)

  let waited = false
  const waiting = api.open(id, { onBusy: "wait" }).then((session) => {
    waited = true
    return session
  })
  await writeText(holder.filesystem, "file", "first")
  expect(waited).toBe(false)
  await holder.close()
  const next = await waiting
  expect(decoder.decode((await next.filesystem.readFile("file")).bytes)).toBe("first")
  await next.close()
})

test("requestTakeover closes another owner's session and returns canonical diskfs:<id> receipt", async () => {
  const owner = createBrowserWorkspacesApi()
  const successor = createBrowserWorkspacesApi()
  const { id } = await owner.create({ name: "main" })
  const session = await owner.open(id)
  await writeText(session.filesystem, "file", "owned")

  const result = await successor.requestTakeover(id, { timeoutMs: 2_000 })
  expect(result.status).toBe("released")
  if (result.status !== "released") throw new Error("takeover was not released")
  expect(result.lastCommit.kind).toBe("durable")
  expect(result.lastCommit.volume).toBe(diskVolumeId(id))
  expect(result.lastCommit.commit).toBeGreaterThan(0n)
  await session.close()
  expect(await readText(successor, id, "file")).toBe("owned")
})

test("a taken-over session posts its receipt before it closes its channel", async () => {
  const owner = createBrowserWorkspacesApi()
  const successor = createBrowserWorkspacesApi()
  const { id } = await owner.create({ name: "main" })
  const session = await owner.open(id)
  await writeText(session.filesystem, "file", "owned")
  const opens = diskOpens()
  const subscribers = channels.get("waffle-workspaces-v1")
  expect(subscribers?.size).toBe(1)
  const [sessionChannel] = subscribers!

  const result = await successor.requestTakeover(id, { timeoutMs: 2_000 })
  expect(result).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: diskVolumeId(id) },
  })
  if (result.status !== "released") throw new Error("takeover was not released")
  expect(result.lastCommit.commit).toBeGreaterThan(0n)
  // The receipt came over the channel: the successor never opened the disk to commit it.
  expect(diskOpens()).toBe(opens)
  expect(subscribers?.has(sessionChannel)).toBe(false)
  await session.close()
  expect(await readText(successor, id, "file")).toBe("owned")
})

test("a read-only session in a fresh API hands over the volume's durable commit", async () => {
  const writer = createBrowserWorkspacesApi()
  const { id } = await writer.create({ name: "main" })
  const written = await writer.open(id)
  await writeText(written.filesystem, "file", "owned")
  await written.close()
  const reader = await createBrowserWorkspacesApi().open(id, { writable: false })

  const result = await createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: 2_000 })
  expect(result).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: diskVolumeId(id) },
  })
  if (result.status !== "released") throw new Error("takeover was not released")
  expect(result.lastCommit.commit).toBeGreaterThan(0n)
  await reader.close()
})

test("a closed session closes its channel", async () => {
  const api = createBrowserWorkspacesApi()
  const { id } = await api.create({ name: "main" })
  const session = await api.open(id)
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(1)
  await session.close()
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(0)
})

test("requestTakeover reports busy when the holder never answers", async () => {
  const api = createBrowserWorkspacesApi()
  const { id } = await api.create({ name: "main" })
  let releaseHolder!: () => void
  void locks.request(
    `waffle-diskfs-lock-${id}`,
    {},
    () => new Promise<void>((r) => (releaseHolder = r)),
  )
  expect(await api.requestTakeover(id, { timeoutMs: 50 })).toEqual({
    status: "busy",
    reason: "unresponsive",
  })
  releaseHolder()
})

test("remove deletes the OPFS volume directory and keeps a two-slot deleted anchor", async () => {
  const api = createBrowserWorkspacesApi()
  const keep = await api.create({ name: "keep" })
  const { id } = await api.create({ name: "doomed" })
  const session = await api.open(id)
  expectErrno(await rejection(api.remove(id)), Errno.EBUSY)
  expect(await api.inspect(id)).toMatchObject({ id })
  await session.close()

  expect(await api.remove(id)).toEqual({ status: "deleted" })
  expect(hasVolumeDir(id)).toBe(false)
  expect(await api.list()).toEqual([keep])
  expectErrno(await rejection(api.inspect(id)), Errno.ENOENT)
  expectErrno(await rejection(api.open(id)), Errno.ENOENT)
  expect(slotStatesFor(id)).toEqual(["deleted", "deleted"])
  expect(await api.remove(id)).toEqual({ status: "deleted" })
  expectErrno(await rejection(api.remove(crypto.randomUUID())), Errno.ENOENT)
})

test("export and import round-trip an OPFS workspace and clean up a failed import draft", async () => {
  const api = createBrowserWorkspacesApi()
  const source = await api.create({ name: "source" })
  const session = await api.open(source.id)
  await writeText(session.filesystem, "notes.txt", "exported")
  await session.close()

  const archive = await collect(api.export(source.id))
  const copy = await api.import(new Blob([new Uint8Array(archive)]).stream(), { name: "copy" })
  expect(copy).toMatchObject({ name: "copy", backend: "opfs" })
  expect(copy.id).not.toBe(source.id)
  expect((await api.list()).map((info) => info.name).toSorted()).toEqual(["copy", "source"])
  expect(await readText(api, copy.id, "notes.txt")).toBe("exported")

  const garbage = new Blob([new Uint8Array([1, 2, 3, 4])]).stream()
  await rejection(api.import(garbage, { name: "broken" }))
  expect((await api.list()).map((info) => info.name).toSorted()).toEqual(["copy", "source"])
  const catalog = new OpfsWorkspaceCatalog(createBrowserCatalogStorage())
  const snap = await catalog.readSnapshot()
  expect(Array.from(snap.rows.values()).filter((row) => row.state === "draft")).toEqual([])
})

test.each(["list", "create"] as const)(
  "%s finishes an interrupted OPFS removal including its volume directory",
  async (call) => {
    const info = await createBrowserWorkspacesApi().create({ name: "orphan" })
    const deleting: CatalogRow = {
      state: "deleting",
      authorized: true,
      info: { ...info, metadata: {} },
    }
    await seedInterruptedRemoval(info.id, deleting, deleting)
    expect(hasVolumeDir(info.id)).toBe(true)

    const next = createBrowserWorkspacesApi()
    if (call === "list") expect(await next.list()).toEqual([])
    else await next.create({ name: "fresh" })
    await until(() => removalFinished(info.id))
    expect(hasVolumeDir(info.id)).toBe(false)
    expect(slotStatesFor(info.id)).toEqual(["deleted", "deleted"])
    expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false)
    expect(await next.remove(info.id)).toEqual({ status: "deleted" })
  },
)

test("the sweep leaves a tombstoned workspace another owner holds, and finishes it once freed", async () => {
  const api = createBrowserWorkspacesApi()
  const keep = await api.create({ name: "keep" })
  const info = await api.create({ name: "held" })
  const deleting: CatalogRow = {
    state: "deleting",
    authorized: true,
    info: { ...info, metadata: {} },
  }
  await seedInterruptedRemoval(info.id, deleting, deleting)
  const lockName = `waffle-diskfs-lock-${info.id}`
  const holder = Promise.withResolvers<void>()
  void locks.request(lockName, { mode: "exclusive" }, () => holder.promise)
  const attempts = (): number => locks.requested.filter((name) => name === lockName).length
  const before = attempts()

  expect(await api.list()).toEqual([keep])
  await until(() => attempts() > before)
  expect(attempts()).toBe(before + 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(hasVolumeDir(info.id)).toBe(true)
  expect(slotStatesFor(info.id)).toEqual(["deleting", "deleting"])
  expect(locks.held(lockName)).toBe(true)

  holder.resolve()
  await until(() => !locks.held(lockName))
  expect(await api.list()).toEqual([keep])
  await until(() => removalFinished(info.id))
  expect(removalFinished(info.id)).toBe(true)
  expect(await api.list()).toEqual([keep])
})

test.each([
  { crash: "after unauthorized deleting", authorized: false, halfDeleted: false, removeDir: false },
  { crash: "after authorized deleting", authorized: true, halfDeleted: false, removeDir: false },
  { crash: "after directory removal", authorized: true, halfDeleted: false, removeDir: true },
  { crash: "between the two deleted writes", authorized: true, halfDeleted: true, removeDir: true },
] as const)(
  "a removal that crashed $crash finishes on the next list sweep",
  async ({ authorized, halfDeleted, removeDir }) => {
    const info = await createBrowserWorkspacesApi().create({ name: "crashed" })
    if (removeDir) {
      await storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.removeEntry(info.id, { recursive: true })
    }
    const emptyInfo = { ...info, metadata: {} }
    if (halfDeleted) {
      await seedInterruptedRemoval(
        info.id,
        { state: "deleting", authorized: true, info: emptyInfo },
        { state: "deleted", info: emptyInfo },
      )
    } else {
      const slot0: CatalogRow = authorized
        ? { state: "deleting", authorized: false, info: emptyInfo }
        : { state: "active", info }
      const slot1: CatalogRow = { state: "deleting", authorized, info: emptyInfo }
      await seedInterruptedRemoval(info.id, slot0, slot1)
    }

    const api = createBrowserWorkspacesApi()
    expect(await api.list()).toEqual([])
    await until(() => removalFinished(info.id))
    expect(removalFinished(info.id)).toBe(true)
    expectErrno(await rejection(api.open(info.id)), Errno.ENOENT)
  },
)

test("a sweep whose removeEntry fails keeps the deleting row, and the next page finishes it", async () => {
  const info = await createBrowserWorkspacesApi().create({ name: "failing" })
  const deleting: CatalogRow = {
    state: "deleting",
    authorized: true,
    info: { ...info, metadata: {} },
  }
  await seedInterruptedRemoval(info.id, deleting, deleting)
  const lockName = `waffle-diskfs-lock-${info.id}`
  let failures = 0
  storage.hooks.onRemoveEntry = (path) => {
    if (path !== `${DISKFS_OPFS_ROOT}/${info.id}`) return
    failures++
    throw new DOMException("Native remove failed", "UnknownError")
  }

  expect(await createBrowserWorkspacesApi().list()).toEqual([])
  await until(() => failures > 0 && !locks.held(lockName))
  expect(failures).toBe(1)
  expect(locks.held(lockName)).toBe(false)
  expect(hasVolumeDir(info.id)).toBe(true)
  expect(slotStatesFor(info.id)).toEqual(["deleting", "deleting"])

  storage.hooks.onRemoveEntry = undefined
  expect(await createBrowserWorkspacesApi().list()).toEqual([])
  await until(() => removalFinished(info.id))
  expect(removalFinished(info.id)).toBe(true)
})

test("remove reports a removal backend that throws synchronously instead of hanging", async () => {
  const id = crypto.randomUUID()
  const failure = new VfsErrnoError(Errno.EIO, "The removal ops threw")
  let locksCalled = 0
  const api = createWorkspacesApi({
    catalog: {
      listRecords: async () => ({ records: [], pendingRemovals: [id] }),
    } as unknown as WorkspaceCatalogStore,
    leaseProvider: { acquire: () => Promise.reject(new Error("No lease in this test")) },
    remover: {
      remove() {
        locksCalled++
        throw failure
      },
    },
  })

  expect(await api.list()).toEqual([])
  const removal = observe(api.remove(id))
  await until(removal.done)
  expect(removal.done()).toBe(true)
  expect(removal.value()).toBe(failure)
  expect(locksCalled).toBe(1)
})

test("remove reports a sweep's lock failure other than a refusal instead of retrying", async () => {
  const info = await createBrowserWorkspacesApi().create({ name: "lock-aborted" })
  const deleting: CatalogRow = {
    state: "deleting",
    authorized: true,
    info: { ...info, metadata: {} },
  }
  await seedInterruptedRemoval(info.id, deleting, deleting)
  const lockName = `waffle-diskfs-lock-${info.id}`
  const failure = new DOMException("Lock request aborted", "AbortError")
  const gate = Promise.withResolvers<void>()
  const request = locks.request.bind(locks)
  let asked = 0
  locks.request = (name, options, callback) => {
    if (name !== lockName || !options.ifAvailable) return request(name, options, callback)
    asked++
    if (asked > 1) return request(name, options, callback)
    return gate.promise.then(() => Promise.reject(failure))
  }

  const api = createBrowserWorkspacesApi()
  let removal: Observed | undefined
  try {
    expect(await api.list()).toEqual([])
    await until(() => asked === 1)
    removal = observe(api.remove(info.id))
  } finally {
    gate.resolve()
  }
  await until(removal!.done)
  expect(removal!.value()).toBe(failure)
  expect(asked).toBe(1)
  expect(hasVolumeDir(info.id)).toBe(true)

  expect(await api.list()).toEqual([])
  await until(() => removalFinished(info.id))
  expect(removalFinished(info.id)).toBe(true)
})

test("an aborted remove does not start its own removal when the sweep it joined is refused", async () => {
  const info = await createBrowserWorkspacesApi().create({ name: "aborted-join" })
  const deleting: CatalogRow = {
    state: "deleting",
    authorized: true,
    info: { ...info, metadata: {} },
  }
  await seedInterruptedRemoval(info.id, deleting, deleting)
  const lockName = `waffle-diskfs-lock-${info.id}`
  const holder = Promise.withResolvers<void>()
  void locks.request(lockName, { mode: "exclusive" }, () => holder.promise)
  const answer = Promise.withResolvers<void>()
  const request = locks.request.bind(locks)
  let asked = 0
  locks.request = (name, options, callback) => {
    if (name !== lockName || !options.ifAvailable) return request(name, options, callback)
    asked++
    return request(name, options, (lock) => answer.promise.then(() => callback(lock)))
  }

  const api = createBrowserWorkspacesApi()
  const controller = new AbortController()
  let removal: Observed | undefined
  try {
    expect(await api.list()).toEqual([])
    await until(() => asked === 1)
    removal = observe(api.remove(info.id, { signal: controller.signal }))
    controller.abort()
    holder.resolve()
    await until(() => !locks.held(lockName) || asked > 1)
  } finally {
    holder.resolve()
    answer.resolve()
  }
  await until(removal!.done)
  expectErrno(removal!.value(), Errno.EINTR)
  expect(asked).toBe(1)
  expect(hasVolumeDir(info.id)).toBe(true)
})

test("create resolves with its published workspace when the sweep's scan throws", async () => {
  const info = {
    id: crypto.randomUUID(),
    name: "published",
    backend: "opfs",
    format: "waffle-diskfs-v1",
    retention: "unknown",
    metadata: {},
    metadataVersion: 1,
  } as const
  let scans = 0
  const api = createWorkspacesApi({
    catalog: {
      createRecord: async () => info,
      listRecords() {
        scans++
        throw new VfsErrnoError(Errno.EIO, "The catalog scan threw")
      },
    } as unknown as WorkspaceCatalogStore,
    leaseProvider: { acquire: () => Promise.reject(new Error("No lease in this test")) },
    remover: {
      remove: () => Promise.reject(new Error("No removal")),
    },
  })

  expect(await api.create({ name: "published" })).toEqual(info)
  expect(scans).toBe(1)
})

test("remove refuses a workspace whose superblock uses a newer diskfs format before tombstoning it", async () => {
  const api = createBrowserWorkspacesApi()
  const info = await api.create({ name: "newer-active" })
  upgradeMetaToFutureMajor(info.id)

  const err = await rejection(api.remove(info.id))
  expect(err).toBeInstanceOf(UnsupportedFormatError)
  expect(await api.inspect(info.id)).toEqual(info)
  expect((await readCatalogRow(info.id))?.state).toBe("active")
  expect(hasVolumeDir(info.id)).toBe(true)
  expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false)
})

test("an unauthorized deleting row over a newer diskfs format still refuses without deleting storage", async () => {
  const api = createBrowserWorkspacesApi()
  const info = await api.create({ name: "newer-unauth" })
  upgradeMetaToFutureMajor(info.id)
  const emptyInfo = { ...info, metadata: {} }
  await seedInterruptedRemoval(
    info.id,
    { state: "active", info },
    { state: "deleting", authorized: false, info: emptyInfo },
  )

  expect(await api.list()).toEqual([])
  const err = await rejection(api.remove(info.id))
  expect(err).toBeInstanceOf(UnsupportedFormatError)
  await until(() => !locks.held(`waffle-diskfs-lock-${info.id}`))
  expect(hasVolumeDir(info.id)).toBe(true)
  expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false)
})
