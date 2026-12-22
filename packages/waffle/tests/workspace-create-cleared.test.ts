import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import {
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { Errno } from "../vfs/errno.js"
import {
  createOpfsWorkspacesApi,
  type OpfsWorkspacesTestOptions,
} from "../vfs/public/browser-workspaces.js"
import type { WorkspacesApi } from "../vfs/public/types.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { CLEARS } from "./fixtures/cleared-origin.js"
import type { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/*
 * Clearing the site's data takes the catalog row of a workspace that is just being made. What the
 * `create` or `import` makes after that has no row, so no later sweep would find it.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { withBrowserStorage } = catalogMountHarness(afterEach)
const CONTENT = new Uint8Array(300_000).fill(7)

function workspaces(onDraftStage?: OpfsWorkspacesTestOptions["onDraftStage"]): WorkspacesApi {
  return createOpfsWorkspacesApi({
    opfsSource: { opfsIo: testOpfsWorker },
    ...(onDraftStage ? { onDraftStage } : {}),
  })
}

/** An archive of a workspace that holds one file. */
async function archiveOfOne(): Promise<Blob> {
  const api = workspaces()
  const { id } = await api.create({ name: "source" })
  const session = await api.open(id)
  const file = await session.filesystem.open("data.bin", { access: "write", create: true })
  await file.write(CONTENT)
  await file.close()
  await session.close()
  return new Response(await api.export(id)).blob()
}

/** The names in `dir`, looked up through a handle from after any clear. */
const namesIn = (dir: FakeOpfsDirectory): Promise<string[]> =>
  Array.fromAsync(dir.values(), ({ name }) => name)

/** The site's directories whose name starts with `prefix`: a page elects a suffix for its root. */
async function rootsOf(storage: FakeBrowserStorage, prefix: string): Promise<FakeOpfsDirectory[]> {
  const names = await namesIn(storage.opfs.handle())
  const roots = names.filter((name) => name.startsWith(prefix))
  return roots.map((name) => storage.opfs.peekDirectory(name)!)
}

/** The volumes the site has files for. A root also holds the mark of its election, a file. */
async function volumes(storage: FakeBrowserStorage): Promise<string[]> {
  const roots = await rootsOf(storage, DISKFS_OPFS_ROOT)
  const names = await Promise.all(
    roots.map(async (root) => (await namesIn(root)).filter((name) => root.hasDirectory(name))),
  )
  return names.flat()
}

/** Take the catalog's rows away and leave every volume. */
async function forgetCatalog(storage: FakeBrowserStorage): Promise<void> {
  for (const catalog of await rootsOf(storage, WORKSPACE_CATALOG_DIR))
    for (const slot of [0, 1] as const) catalog.evict(workspaceCatalogSlotName(slot))
}

const MAKERS: readonly (readonly [
  string,
  (api: WorkspacesApi, archive: Blob) => Promise<unknown>,
])[] = [
  ["create", (api) => api.create({ name: "overtaken" })],
  ["import", (api, archive) => api.import(archive.stream(), { name: "overtaken" })],
]
const CASES = MAKERS.flatMap(([maker, make]) =>
  CLEARS.map(([engine, clear]) => ({ maker, make, engine, clear })),
)

test.each(CASES)(
  "$engine: $maker that a clear overtakes before it makes files leaves none behind",
  async ({ make, clear }) => {
    const storage = withBrowserStorage()
    const archive = await archiveOfOne()
    let made: string | undefined
    let madeAfterTheClear = false
    const api = workspaces(async (stage, id) => {
      if (stage === "after-draft-row") clear(storage.opfs)
      if (stage !== "after-format") return
      made = id
      madeAfterTheClear = (await volumes(storage)).includes(id)
    })

    expect(await rejection(make(api, archive))).toMatchObject({ errno: Errno.ENOENT })
    expect(made).toBeDefined()
    expect(madeAfterTheClear).toBe(true)
    expect(await volumes(storage)).toEqual([])
    expect(await workspaces().list()).toEqual([])
    const { id } = await workspaces().create({ name: "afterwards" })
    expect(await volumes(storage)).toEqual([id])
  },
)

test.each(MAKERS)(
  "a %s keeps its files if it may have been published before its row vanished",
  async (_label, make) => {
    const storage = withBrowserStorage()
    const archive = await archiveOfOne()
    let made: string | undefined
    const api = workspaces(async (stage, id) => {
      if (stage !== "between-publish-slots") return
      made = id
      await forgetCatalog(storage)
    })

    expect(await rejection(make(api, archive))).toMatchObject({ errno: Errno.ENOENT })
    expect(await volumes(storage)).toContain(made!)
  },
)

test("a failed create touches no other files without a row, and neither does a sweep", async () => {
  const storage = withBrowserStorage()
  const { id: other } = await workspaces().create({ name: "other" })
  await forgetCatalog(storage)
  const api = workspaces(async (stage) => {
    if (stage === "after-format") await forgetCatalog(storage)
  })

  expect(await rejection(api.create({ name: "overtaken" }))).toMatchObject({ errno: Errno.ENOENT })
  expect(await volumes(storage)).toEqual([other])
  const { id: next } = await workspaces().create({ name: "next" })
  await workspaces().list()
  await workspaces().remove(next)
  expect(await volumes(storage)).toEqual([other])
})
