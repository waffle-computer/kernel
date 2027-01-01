/** What Chromium 159.0.8154.6 does with a file that somebody found before the site's data was cleared, and opens after that. */
import { expect, test } from "bun:test"
import { OpfsClient } from "../origin/opfs-handles.ts"
import { Origin } from "../origin/origin.ts"

const HELD = "NoModificationAllowedError"
const GONE = "NotFoundError"

/** One client has the file open, and another one has found it. */
async function site() {
  const origin = new Origin()
  const owner = new OpfsClient("owner")
  const find = (client: OpfsClient) =>
    origin.opfs.handle(client).getFileHandle("volume", { create: true })
  const handle = await (await find(owner)).createSyncAccessHandle()
  const entry = await find(new OpfsClient("waiter"))
  const attempt = (): Promise<string> =>
    entry.createSyncAccessHandle().then(
      () => "opened",
      (error: Error) => error.name,
    )
  const end = (): void => {
    for (const { free } of owner.stop()) free()
  }
  expect(await attempt()).toBe(HELD)
  return { origin, handle, attempt, end, findAnew: () => find(new OpfsClient("new")) }
}

test("a file that was open at the clear stays held, and no try to open it breaks the site's files", async () => {
  const { origin, attempt, findAnew } = await site()
  origin.clearSiteData()
  expect(await attempt()).toBe(HELD)
  expect(origin.opfs.originBroken).toBe(false)
  // The file that has its name after the clear is another one.
  await (await findAnew()).createSyncAccessHandle()
})

test("it stays held when its owner closes it after the clear, or is ended", async () => {
  const [closed, ended] = [await site(), await site()]
  for (const { origin } of [closed, ended]) origin.clearSiteData()
  closed.handle.close()
  ended.end()
  for (const { origin, attempt } of [closed, ended]) {
    expect(await attempt()).toBe(HELD)
    expect(origin.opfs.originBroken).toBe(false)
  }
})

test("a try to open a file that was closed before the clear breaks the site's files", async () => {
  const [closed, ended] = [await site(), await site()]
  closed.handle.close()
  ended.end()
  for (const { origin, attempt } of [closed, ended]) {
    origin.clearSiteData()
    expect(await attempt()).toBe(GONE)
    expect(origin.opfs.originBroken).toBe(true)
  }
})

/** What a new page does with the site's folder after the clear, and an old one with the folder from before. */
type Folder = ReturnType<Origin["opfs"]["handle"]>
const USES = {
  "has not come": undefined,
  "has only asked for the folder": () => undefined,
  "has listed the folder": (folder: Folder) => Array.fromAsync(folder.values()),
  "has looked for a file": (folder: Folder) => folder.getFileHandle("nothing"),
  "has looked for a folder": (folder: Folder) => folder.getDirectoryHandle("nothing"),
  "has made a file": (folder: Folder) => folder.getFileHandle("fresh", { create: true }),
} as const
const OLD_CALLS = [
  "open",
  "make",
  "remove",
  "look for a file",
  "look for a folder",
  "list",
] as const
type OldCall = (typeof OLD_CALLS)[number]
const oldCalls = (folder: Folder, attempt: () => Promise<string>) =>
  ({
    open: attempt,
    make: () => folder.getFileHandle("late", { create: true }),
    remove: () => folder.removeEntry("volume"),
    "look for a file": () => folder.getFileHandle("volume"),
    "look for a folder": () => folder.getDirectoryHandle("volume"),
    list: () => Array.fromAsync(folder.values()),
  }) as const satisfies Readonly<Record<OldCall, () => Promise<unknown>>>

/** Each was tried four times or more. The file was closed before the clear. */
const BREAKS: Readonly<Record<keyof typeof USES, readonly OldCall[]>> = {
  "has not come": ["open", "make", "remove"],
  "has only asked for the folder": ["remove", "look for a file", "look for a folder", "list"],
  "has listed the folder": [],
  "has looked for a file": [],
  "has looked for a folder": [],
  "has made a file": [],
}
const NAMES = Object.keys(USES) as (keyof typeof USES)[]
test.each(NAMES)("which old calls break the site's files when a new page %s", async (name) => {
  const broken: OldCall[] = []
  for (const call of OLD_CALLS) {
    const { origin, handle, attempt } = await site()
    const old = origin.opfs.handle(new OpfsClient("old"))
    handle.close()
    origin.clearSiteData()
    const use = USES[name]
    if (use) await Promise.allSettled([use(origin.opfs.handle(new OpfsClient("new")))])
    await Promise.allSettled([oldCalls(old, attempt)[call]()])
    if (origin.opfs.originBroken) broken.push(call)
  }
  expect(broken).toEqual([...BREAKS[name]])
})

test.each(OLD_CALLS)("an old page's try to %s deletes what a new one has made", async (call) => {
  const { origin, handle, attempt, findAnew } = await site()
  const old = origin.opfs.handle(new OpfsClient("old"))
  handle.close()
  origin.clearSiteData()
  const fresh = await (await findAnew()).createSyncAccessHandle()
  await Promise.allSettled([oldCalls(old, attempt)[call]()])
  expect(origin.opfs.originBroken).toBe(false)
  expect(origin.opfs.names()).toEqual([])
  // Whoever has the new file open hears nothing of it.
  expect(fresh.write(new Uint8Array(1))).toBe(1)
})

test("an old listing says nothing of a new page that has only asked for the folder, and is refused after that", async () => {
  const { origin, findAnew } = await site()
  const old = origin.opfs.handle(new OpfsClient("old"))
  const listing = () => Array.fromAsync(old.values()).catch((error: Error) => error.name)
  origin.clearSiteData()
  origin.opfs.handle(new OpfsClient("new"))
  expect(await listing()).toEqual([])
  origin.clearSiteData()
  await findAnew()
  expect(await listing()).toBe("InvalidStateError")
})

test("Firefox closes the Worker's handles before deleting the site", async () => {
  const origin = new Origin()
  const worker = new OpfsClient("worker")
  const root = origin.opfs.handle(worker)
  const entry = await root.getFileHandle("volume", { create: true })
  const old = await entry.createSyncAccessHandle()
  const other = await (await root.getFileHandle("other", { create: true })).createSyncAccessHandle()
  old.write(Uint8Array.of(42))
  worker.closeAll()
  expect(worker.holding).toBe(false)
  expect(() => old.getSize()).toThrow("AccessHandle is closed")
  expect(() => old.write(Uint8Array.of(0))).toThrow("AccessHandle is closed")
  expect(() => other.flush()).toThrow("AccessHandle is closed")
  expect(origin.opfs.peekFile("volume")).toEqual(Uint8Array.of(42))
  const reopened = await entry.createSyncAccessHandle()
  old.close()
  expect(reopened.getSize()).toBe(1)
  reopened.close()
})
