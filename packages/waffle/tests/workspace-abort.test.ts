import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { ArchiveError } from "../vfs/archive/index.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { WORKSPACE_CATALOG_DIR, workspaceCatalogSlotName } from "../vfs/diskfs/opfs-layout.js"
import { OPFS_QUEUE_WAIT_MS } from "../vfs/diskfs/opfs-messages.js"
import {
  WORKSPACE_CATALOG_LOCK_NAME,
  readCatalogRow,
  type OpfsCatalogSlotRead,
} from "../vfs/diskfs/workspace-catalog.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno } from "../vfs/errno.js"
import {
  createBrowserCatalogStorage,
  createOpfsWorkspacesApi,
  type OpfsWorkspacesTestOptions,
} from "../vfs/public/browser-workspaces.js"
import type { WorkspacesApi } from "../vfs/public/types.js"
import { lockEligibleDisk } from "../vfs/worker/disk-open.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"
import { TestOpfsWorker, testOpfsWorker } from "./fixtures/opfs-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/*
 * Each case makes one call wait, for OPFS handles that a stopping Worker keeps or for the catalog's
 * lock, and aborts it there. The call must settle while the wait's cause is still in place.
 */

const HANDLES = 2
const LISTED = { state: "active" }
const reason = new Error("no longer wanted")
const releases: (() => void)[] = []
let retire: (() => Promise<void>) | undefined

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  await retire?.()
  retire = undefined
})

function setup(
  onDraftStage?: OpfsWorkspacesTestOptions["onDraftStage"],
  { handles = HANDLES, opfsIo = testOpfsWorker } = {},
) {
  const storage = installFakeBrowserStorage()
  retire = () => storage.retire()
  const host = new OpfsIoHost(handles)
  const api = createOpfsWorkspacesApi({
    opfsHost: host,
    opfsSource: { opfsIo },
    ...(onDraftStage ? { onDraftStage } : {}),
  })
  return { storage, host, api, abort: new AbortController() }
}

type Env = ReturnType<typeof setup>

/** Keep every handle with a Worker that does not exit until the returned release runs. */
async function holdHandles(host: OpfsIoHost): Promise<() => void> {
  const worker = new TestOpfsWorker()
  const owner = host.owner({ opfsIo: () => worker.asWorker() })
  await owner.open(HANDLES)
  worker.delayExit = true
  void Promise.resolve(owner.stop(false)).catch(() => {})
  const release = () => worker.exit()
  releases.push(release)
  return release
}

/**
 * An open volume with every handle, as a mounted root has, whose Worker does not answer when asked
 * to give some back. `asked` resolves once it was asked, and `answer()` then lets it answer.
 */
async function silentVolume(host: OpfsIoHost, handles: number) {
  const worker = new TestOpfsWorker()
  const owner = host.owner({ opfsIo: () => worker.asWorker() })
  releases.push(() => void owner.stop(false))
  expect((await owner.open()).maxHandles).toBe(handles)
  const trims = worker.trims!
  const reply = trims.onmessage!
  const asked = Promise.withResolvers<void>()
  let answer = (): void => {}
  trims.onmessage = (event) => {
    answer = () => reply.call(trims, event)
    asked.resolve()
  }
  return { asked: asked.promise, answer: () => answer() }
}

/** Hold the catalog's lock, as another page would, until the returned release runs. */
async function holdCatalog({ storage }: Env): Promise<() => void> {
  const held = Promise.withResolvers<void>()
  const granted = Promise.withResolvers<void>()
  void storage.locks.request(WORKSPACE_CATALOG_LOCK_NAME, {}, () => {
    granted.resolve()
    return held.promise
  })
  releases.push(held.resolve)
  await granted.promise
  return held.resolve
}

/** Resolves once a catalog operation holds the catalog's lock and has had time to ask for a handle. */
async function catalogWaitsForHandle({ storage }: Env): Promise<void> {
  while (!storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)) await Bun.sleep(0)
  for (let turn = 0; turn < 10; turn++) await Bun.sleep(0)
}

async function archiveOf({ api }: Env): Promise<Blob> {
  const { id } = await api.create({ name: "source" })
  return new Response(api.export(id)).blob()
}

/** The import's workspace is gone: no row, no files, and nobody holds its lock. */
async function expectDiscarded({ storage, api }: Env, id: string): Promise<void> {
  await storage.locks.whenFree(workspaceLockName(id))
  expect(await readCatalogRow(id)).toBeUndefined()
  const disks = await storage.opfs.getDirectoryHandle("waffle-disks", { create: true })
  expect(await rejection(disks.getDirectoryHandle(id))).toMatchObject({ name: "NotFoundError" })
  expect((await api.list()).map((info) => info.id)).not.toContain(id)
}

test("an import aborted while its first catalog write waits for a handle writes nothing", async () => {
  const env = setup()
  const seed = await env.api.create({ name: "seed" })
  const release = await holdHandles(env.host)
  const importing = rejection(
    env.api.import(new Blob().stream(), { name: "unwanted", signal: env.abort.signal }),
  )
  await catalogWaitsForHandle(env)
  env.abort.abort(reason)
  expect(await importing).toBe(reason)
  expect(env.host.reservedHandles).toBe(HANDLES)
  // Nothing was written, so no cleanup keeps the catalog from a page that has handles of its own.
  const elsewhere = createOpfsWorkspacesApi({
    opfsHost: new OpfsIoHost(HANDLES),
    opfsSource: { opfsIo: testOpfsWorker },
  })
  const started = performance.now()
  const next = await elsewhere.create({ name: "next" })
  // A cleanup would hold the catalog's lock until its own wait for a handle ran out.
  expect(performance.now() - started).toBeLessThan(OPFS_QUEUE_WAIT_MS / 2)
  expect(env.host.reservedHandles).toBe(HANDLES)
  release()
  expect((await env.api.list()).map(({ id }) => id)).toEqual([seed.id, next.id])
})

test("an import or a removal aborted while a volume is asked for handles rejects at once", async () => {
  const handles = 4
  const env = setup(undefined, { handles })
  const { id } = await env.api.create({ name: "kept" })
  const { asked } = await silentVolume(env.host, handles)
  const importing = rejection(
    env.api.import(new Blob().stream(), { name: "unwanted", signal: env.abort.signal }),
  )
  await asked
  const stop = new AbortController()
  const removing = rejection(env.api.remove(id, { signal: stop.signal }))
  // The removal waits behind the import, first for the catalog's lock and then for its request.
  await env.storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME)
  const started = performance.now()
  env.abort.abort(reason)
  expect(await importing).toBe(reason)
  await catalogWaitsForHandle(env)
  stop.abort()
  expect(await removing).toMatchObject({ errno: Errno.EINTR })
  // Without the abort, both wait until the volume's time to answer has run out.
  expect(performance.now() - started).toBeLessThan(OPFS_QUEUE_WAIT_MS / 2)
  expect(env.host.reservedHandles).toBe(handles)
  expect(await readCatalogRow(id)).toMatchObject(LISTED)
})

test("a volume that gives handles back after the abort leaves them free", async () => {
  const handles = 4
  const env = setup(undefined, { handles })
  const { asked, answer } = await silentVolume(env.host, handles)
  const importing = rejection(
    env.api.import(new Blob().stream(), { name: "unwanted", signal: env.abort.signal }),
  )
  await asked
  env.abort.abort(reason)
  expect(await importing).toBe(reason)
  expect(env.host.reservedHandles).toBe(handles)
  answer()
  while (env.host.reservedHandles === handles) await Bun.sleep(0)
  expect(env.host.reservedHandles).toBe(handles - 1)
  // The aborted write did not take the handle, so the next one can.
  await env.host.withCatalogHandle(async () => {})
  expect(env.host.reservedHandles).toBe(handles - 1)
})

test("an import aborted while its volume waits for handles is discarded once they return", async () => {
  let draft = ""
  let release = (): void => {}
  const env: Env = setup(async (stage, id) => {
    if (stage !== "after-draft-row") return
    draft = id
    release = await holdHandles(env.host)
    setTimeout(() => env.abort.abort(reason), 5)
  })
  const importing = env.api.import(new Blob().stream(), {
    name: "unwanted",
    signal: env.abort.signal,
  })
  expect(await rejection(importing)).toBe(reason)
  // The cleanup still needs a handle. Until it gets one, the workspace's lock keeps others away.
  expect(env.storage.locks.held(workspaceLockName(draft))).toBe(true)
  expect(await readCatalogRow(draft)).toMatchObject({ state: "draft" })
  release()
  await expectDiscarded(env, draft)
})

test("an import aborted while it reads the archive does not wait for its cleanup", async () => {
  let draft = ""
  let release = (): void => {}
  const env: Env = setup(async (stage, id) => {
    if (stage !== "after-format") return
    draft = id
    release = await holdCatalog(env)
  })
  const reading = Promise.withResolvers<void>()
  const silent = new ReadableStream<Uint8Array>({ pull: () => reading.resolve() })
  const importing = rejection(
    env.api.import(silent, { name: "unwanted", signal: env.abort.signal }),
  )
  await reading.promise
  while (!draft) await Bun.sleep(0)
  env.abort.abort(reason)
  expect(await importing).toMatchObject({ code: "ABORTED" })
  expect(await readCatalogRow(draft)).toMatchObject({ state: "draft" })
  release()
  await expectDiscarded(env, draft)
})

test("an import aborted while its publication waits for the catalog is discarded", async () => {
  let draft = ""
  let release = (): void => {}
  let importing = false
  const env: Env = setup(async (stage, id) => {
    if (!importing || stage !== "after-format") return
    draft = id
    release = await holdCatalog(env)
  })
  const archive = await archiveOf(env)
  importing = true
  const result = rejection(
    env.api.import(archive.stream(), { name: "unwanted", signal: env.abort.signal }),
  )
  while (!draft) await Bun.sleep(0)
  await env.storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME)
  env.abort.abort(reason)
  expect(await result).toBe(reason)
  release()
  await expectDiscarded(env, draft)
})

test("an import aborted while its volume closes does not wait for the volume's Worker", async () => {
  let draft = ""
  let importing = false
  let volume: TestOpfsWorker | undefined
  const workers: TestOpfsWorker[] = []
  const opfsIo = () => {
    const worker = new TestOpfsWorker()
    workers.push(worker)
    return worker.asWorker()
  }
  const env: Env = setup(
    (stage, id) => {
      if (!importing || stage !== "after-format") return
      draft = id
      volume = workers.at(-1)!
      volume.delayExit = true
    },
    { opfsIo },
  )
  const archive = await archiveOf(env)
  importing = true
  const result = rejection(
    env.api.import(archive.stream(), { name: "unwanted", signal: env.abort.signal }),
  )
  while (!volume) await Bun.sleep(0)
  releases.push(() => volume?.exit())
  await volume.stopping.promise
  env.abort.abort(reason)
  expect(await result).toBe(reason)
  // The cleanup waits for that Worker's exit, under the workspace's lock.
  expect(env.storage.locks.held(workspaceLockName(draft))).toBe(true)
  expect(await readCatalogRow(draft)).toMatchObject({ state: "draft" })
  volume.exit()
  await expectDiscarded(env, draft)
})

test("an abort during a failed import's cleanup reports the failure at once", async () => {
  let draft = ""
  let release = (): void => {}
  const env: Env = setup(async (stage, id) => {
    if (stage !== "after-format") return
    draft = id
    release = await holdCatalog(env)
  })
  const importing = rejection(
    env.api.import(new Blob(["not an archive"]).stream(), {
      name: "unwanted",
      signal: env.abort.signal,
    }),
  )
  await env.storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME)
  env.abort.abort(reason)
  const failure = await importing
  expect(failure).toBeInstanceOf(ArchiveError)
  expect(failure).not.toMatchObject({ code: "ABORTED" })
  release()
  await expectDiscarded(env, draft)
})

test("an import aborted after it was published completes", async () => {
  let importing = false
  const env: Env = setup((stage) => {
    if (importing && stage === "between-publish-slots") env.abort.abort(reason)
  })
  const archive = await archiveOf(env)
  importing = true
  const info = await env.api.import(archive.stream(), { name: "kept", signal: env.abort.signal })
  expect(env.abort.signal.aborted).toBe(true)
  expect(await readCatalogRow(info.id)).toMatchObject(LISTED)
})

test("a removal aborted while it waits for a handle leaves the workspace as it was", async () => {
  const env = setup()
  const { id } = await env.api.create({ name: "kept" })
  const release = await holdHandles(env.host)
  const removing = rejection(env.api.remove(id, { signal: env.abort.signal }))
  await catalogWaitsForHandle(env)
  env.abort.abort()
  expect(await removing).toMatchObject({ errno: Errno.EINTR })
  expect(env.host.reservedHandles).toBe(HANDLES)
  expect(env.storage.locks.held(workspaceLockName(id))).toBe(false)
  release()
  expect(await readCatalogRow(id)).toMatchObject(LISTED)
  await (await env.api.open(id)).close()
})

test("a removal aborted after it marked the workspace deleted finishes", async () => {
  const env = setup()
  const { id } = await env.api.create({ name: "gone" })
  env.storage.hooks.onRemoveEntry = () => env.abort.abort()
  expect(await env.api.remove(id, { signal: env.abort.signal })).toEqual({ status: "deleted" })
  expect(env.abort.signal.aborted).toBe(true)
  expect(await readCatalogRow(id)).toMatchObject({ state: "deleted" })
})

test("an open aborted while it confirms an unfinished publication lets go of the catalog", async () => {
  let draft = ""
  const env = setup((stage, id) => {
    if (stage !== "between-publish-slots") return
    draft = id
    throw new Error("the page went away")
  })
  await rejection(env.api.create({ name: "unfinished" }))
  await holdHandles(env.host)
  const opening = rejection(env.api.open(draft, { signal: env.abort.signal }))
  await catalogWaitsForHandle(env)
  const started = performance.now()
  env.abort.abort()
  expect(await opening).toMatchObject({ errno: Errno.EINTR })
  await env.storage.locks.whenFree(WORKSPACE_CATALOG_LOCK_NAME)
  // Without the abort, the write gives up the lock only when its wait for a handle runs out.
  expect(performance.now() - started).toBeLessThan(env.host.handoffMs / 2)
  expect(env.host.reservedHandles).toBe(HANDLES)
})

test("an export aborted while it waits for handles ends its stream", async () => {
  const env = setup()
  const { id } = await env.api.create({ name: "kept" })
  await holdHandles(env.host)
  const reading = rejection(env.api.export(id, { signal: env.abort.signal }).getReader().read())
  while (!env.storage.locks.held(workspaceLockName(id))) await Bun.sleep(0)
  env.abort.abort()
  expect(await reading).toMatchObject({ code: "ABORTED" })
  expect(env.host.reservedHandles).toBe(HANDLES)
})

const TORN = new Uint8Array([1, 2, 3])
const TORN_SLOT: OpfsCatalogSlotRead = { kind: "present", bytes: TORN }

/** The workspaces API of a page whose catalog reads look damaged from the `nth` on. */
function apiTornFrom(nth: number, { host }: Env, opfsIo = testOpfsWorker): WorkspacesApi {
  const base = createBrowserCatalogStorage(host, { opfsIo })
  let reads = 0
  return createOpfsWorkspacesApi({
    opfsHost: host,
    opfsSource: { opfsIo },
    catalogStorage: {
      ...base,
      async readSlots() {
        reads++
        return reads < nth ? base.readSlots() : [TORN_SLOT, TORN_SLOT]
      },
    },
  })
}

/** Abort `call` once it waits for the catalog's lock, which another page keeps throughout. */
async function abortAtCatalogLock({ storage, abort }: Env, call: Promise<unknown>) {
  const failure = rejection(call)
  await Promise.race([storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME), failure])
  expect(storage.locks.queued(WORKSPACE_CATALOG_LOCK_NAME)).toHaveLength(1)
  abort.abort()
  expect(storage.locks.queued(WORKSPACE_CATALOG_LOCK_NAME)).toHaveLength(0)
  return failure
}

const CATALOG_READS = [
  { nth: 1, when: "before it asks for the workspace" },
  { nth: 2, when: "before it opens the volume" },
  { nth: 3, when: "after it opened the volume" },
] as const

const ABORTABLE_READERS = [
  {
    name: "an export",
    start: (api: WorkspacesApi, id: string, signal: AbortSignal): Promise<unknown> =>
      api.export(id, { signal }).getReader().read(),
    failure: { code: "ABORTED" },
  },
  {
    name: "an open",
    start: (api: WorkspacesApi, id: string, signal: AbortSignal): Promise<unknown> =>
      api.open(id, { signal, writable: false }),
    failure: { errno: Errno.EINTR },
  },
] as const

for (const { name, start, failure } of ABORTABLE_READERS) {
  test.each(CATALOG_READS)(`${name} aborted while it confirms damage $when`, async ({ nth }) => {
    const env = setup()
    const { id } = await env.api.create({ name: "kept" })
    await holdCatalog(env)
    const call = start(apiTornFrom(nth, env), id, env.abort.signal)
    expect(await abortAtCatalogLock(env, call)).toMatchObject(failure)
    await env.storage.locks.whenFree(workspaceLockName(id))
    expect(env.storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)
  })
}

test("an export that found damage reports it when the abort comes while its volume closes", async () => {
  const env = setup()
  const { id } = await env.api.create({ name: "kept" })
  const worker = new TestOpfsWorker()
  worker.delayExit = true
  releases.push(() => worker.exit())
  const api = apiTornFrom(3, env, () => worker.asWorker())
  const reading = rejection(api.export(id, { signal: env.abort.signal }).getReader().read())
  await worker.stopping.promise
  expect(env.storage.locks.held(workspaceLockName(id))).toBe(true)
  env.abort.abort()
  worker.exit()
  expect(await reading).toMatchObject({ code: "CORRUPT_DISK" })
  await env.storage.locks.whenFree(workspaceLockName(id))
})

test("an export whose first catalog read failed before the abort reports that failure", async () => {
  const env = setup()
  const started = Promise.withResolvers<void>()
  const slots = Promise.withResolvers<never>()
  const api = createOpfsWorkspacesApi({
    catalogStorage: {
      ...createBrowserCatalogStorage(),
      readSlots() {
        started.resolve()
        return slots.promise
      },
    },
  })
  const reading = rejection(api.export("any", { signal: env.abort.signal }).getReader().read())
  await started.promise
  slots.reject(new DOMException("read failed", "NotReadableError"))
  env.abort.abort()
  expect(await reading).toMatchObject({ errno: Errno.EIO })
})

test("a kernel start aborted while it confirms damage leaves the catalog's lock queue", async () => {
  const env = setup()
  env.storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
  const dir = env.storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  for (const slot of [0, 1] as const) dir.setFile(workspaceCatalogSlotName(slot), TORN)
  await holdCatalog(env)
  const call = lockEligibleDisk(
    "root",
    { at: "/", type: "diskfs" },
    { mounts: [] },
    env.abort.signal,
  )
  expect(await abortAtCatalogLock(env, call)).toBe(env.abort.signal.reason)
  expect(env.storage.locks.held(workspaceLockName("root"))).toBe(false)
})
