import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { WORKSPACE_CATALOG_LOCK_NAME, readCatalogRow } from "../vfs/diskfs/workspace-catalog.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno } from "../vfs/errno.js"
import {
  createOpfsWorkspacesApi,
  type OpfsWorkspacesTestOptions,
} from "../vfs/public/browser-workspaces.js"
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

function setup(onDraftStage?: OpfsWorkspacesTestOptions["onDraftStage"]) {
  const storage = installFakeBrowserStorage()
  retire = () => storage.retire()
  const host = new OpfsIoHost(HANDLES)
  const api = createOpfsWorkspacesApi({
    opfsHost: host,
    opfsSource: { opfsIo: testOpfsWorker },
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
  const release = await holdHandles(env.host)
  const importing = rejection(
    env.api.import(new Blob().stream(), { name: "unwanted", signal: env.abort.signal }),
  )
  await catalogWaitsForHandle(env)
  env.abort.abort(reason)
  expect(await importing).toBe(reason)
  expect(env.host.reservedHandles).toBe(HANDLES)
  release()
  expect((await env.api.create({ name: "next" })).name).toBe("next")
  expect((await env.api.list()).map(({ name }) => name)).toEqual(["next"])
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
