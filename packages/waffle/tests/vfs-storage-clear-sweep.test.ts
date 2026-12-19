import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_ROOT,
  ensureStorageRoot,
  findStorageRoot,
  OpfsIoKind,
  WORKSPACE_CATALOG_DIR,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { removeOpfsVolumeDirectory } from "../vfs/public/browser-workspace-disk.js"
import type { WorkspaceId } from "../vfs/public/types.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const CONTEXT = "test storage"
const VOLUME = "swept" as WorkspaceId
const HANDOFF_MS = 1_000

let storage: FakeBrowserStorage | undefined
afterEach(() => storage?.retire())

/** Clear every storage type right before the OPFS call number `at`, unless that call itself writes. */
function clearBefore(at: number, { opfs, hooks }: FakeBrowserStorage) {
  const seen = { calls: 0, cleared: false }
  const call = (writes: boolean) => {
    seen.calls += 1
    if (seen.calls !== at || writes) return
    seen.cleared = true
    opfs.clearBucket()
  }
  hooks.onGetDirectory = (_, create) => call(create)
  hooks.onGetFile = (_, create) => call(create)
  hooks.onReadFile = () => call(false)
  hooks.onList = () => call(false)
  hooks.onRemoveEntry = () => call(true)
  hooks.onOpenSyncAccessHandle = () => call(true)
  return seen
}

/** Every request that reaches a path, in the order a new volume meets them. */
async function useWorker(): Promise<void> {
  const engine = new OpfsIoWorkerEngine()
  const requests = [
    {
      kind: OpfsIoKind.OPEN,
      dirName: VOLUME,
      create: true,
      readOnly: false,
      maxHandles: MIN_RUNTIME_OPFS_HANDLES,
      handoffMs: HANDOFF_MS,
      openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
    },
    { kind: OpfsIoKind.PROVISION, extent: 0 },
    { kind: OpfsIoKind.PROVISION, extent: 1 },
    { kind: OpfsIoKind.READ, extent: 0, block: 0 },
    { kind: OpfsIoKind.TRUNCATE_EXTENT, extent: 1, blockCount: 1 },
    { kind: OpfsIoKind.RECLAIM_EXTENT, extent: 1 },
    { kind: OpfsIoKind.CHECK },
    {
      kind: OpfsIoKind.PUBLISH_ROOT,
      expectedSequence: "0",
      slot: 0,
      bytes: new Uint8Array(BLOCK_SIZE).buffer,
    },
    { kind: OpfsIoKind.DETACH, stamp: true },
    { kind: OpfsIoKind.CATALOG_WRITE, slot: 0, bytes: new ArrayBuffer(8), handoffMs: HANDOFF_MS },
    {
      kind: OpfsIoKind.CATALOG_FLUSH,
      slot: 0,
      expectedBytes: new ArrayBuffer(8),
      handoffMs: HANDOFF_MS,
    },
  ]
  for (const [id, body] of requests.entries())
    await engine.handle({ id, incarnation: 1, ...body } as unknown as OpfsIoRequest)
}

/** What a site can hold when a page comes to it. */
const SITES: readonly (readonly [string, readonly string[]])[] = [
  ["an empty site", []],
  ["a site with volumes and no suffix", [DISKFS_OPFS_ROOT]],
  ["a site with a catalog and no suffix", [WORKSPACE_CATALOG_DIR]],
  ["a site with an abandoned candidate", [`${DISKFS_OPFS_ROOT}-a`]],
  [
    "a site with abandoned candidates beside storage without a suffix",
    [DISKFS_OPFS_ROOT, `${DISKFS_OPFS_ROOT}-a`, `${DISKFS_OPFS_ROOT}-b`],
  ],
  [
    "a site with only a directory a cleared page brought back",
    [`${DISKFS_OPFS_ROOT}-a`, `${DISKFS_OPFS_ROOT}-a/volume`],
  ],
  [
    "a site with such a directory beside volumes without a suffix",
    [DISKFS_OPFS_ROOT, `${DISKFS_OPFS_ROOT}-a`, `${DISKFS_OPFS_ROOT}-a/volume`],
  ],
  [
    "a site with such a directory beside a catalog without a suffix",
    [WORKSPACE_CATALOG_DIR, `${DISKFS_OPFS_ROOT}-a`, `${DISKFS_OPFS_ROOT}-a/volume`],
  ],
  [
    "a site with such a directory and an abandoned candidate",
    [`${DISKFS_OPFS_ROOT}-a`, `${DISKFS_OPFS_ROOT}-a/volume`, `${DISKFS_OPFS_ROOT}-b`],
  ],
]

const USES: readonly (readonly [string, () => Promise<unknown>])[] = [
  ["finding the root", () => findStorageRoot(CONTEXT)],
  ["electing and opening the root", () => electAndOpen()],
  ["an I/O Worker's requests", useWorker],
  ["removing a volume", () => removeOpfsVolumeDirectory(VOLUME, HANDOFF_MS)],
]

async function electAndOpen(): Promise<void> {
  const root = await ensureStorageRoot(CONTEXT)
  await root.openCatalog(true)
  await root.openDisks(true)
}

function siteWith(directories: readonly string[]): FakeBrowserStorage {
  const site = installFakeBrowserStorage({ empty: true })
  for (const path of directories) {
    const [name, child] = path.split("/")
    if (child) site.opfs.peekDirectory(name!)!.addDirectory(child)
    else site.opfs.addDirectory(name!)
  }
  return site
}

/**
 * In Chromium a create, a sync handle open or a removal through a handle from before a clear breaks
 * the site's OPFS. A clear that overtakes such a call cannot be noticed in time. One that lands
 * before a lookup, a listing or a read can, so no such call may follow it through an old handle.
 */
for (const [use, run] of USES) {
  test.each(SITES)(`${use}: no clear before a lookup breaks %s`, async (_, directories) => {
    let swept = 0
    for (let at = 1; ; at++) {
      storage = siteWith(directories)
      const seen = clearBefore(at, storage)
      await run().catch(() => {})
      expect({ at, broken: storage.opfs.originBroken }).toEqual({ at, broken: false })
      for (const hook of Object.keys(storage.hooks)) delete storage.hooks[hook as never]
      await storage.retire()
      storage = undefined
      if (seen.calls < at) break
      if (seen.cleared) swept += 1
    }
    expect(swept).toBeGreaterThan(0)
  })
}
