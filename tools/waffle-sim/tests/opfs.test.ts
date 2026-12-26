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

test("once a new page has asked for the site's files, such a try deletes what was made since the clear", async () => {
  const { origin, handle, attempt, findAnew } = await site()
  handle.close()
  origin.clearSiteData()
  const fresh = await (await findAnew()).createSyncAccessHandle()
  expect(await attempt()).toBe(GONE)
  expect(origin.opfs.originBroken).toBe(false)
  expect(origin.opfs.names()).toEqual([])
  // Whoever has the new file open hears nothing of it.
  expect(fresh.write(new Uint8Array(1))).toBe(1)
})

test("a listing of the folder from before the clear deletes them too", async () => {
  const { origin, findAnew } = await site()
  const old = origin.opfs.handle(new OpfsClient("old"))
  origin.clearSiteData()
  const fresh = origin.opfs.handle(new OpfsClient("new"))
  await fresh.getDirectoryHandle("made", { create: true })
  await findAnew()
  const listing = Array.fromAsync(old.values())
  expect(await listing.catch((error: Error) => error.name)).toBe("InvalidStateError")
  expect(origin.opfs.names()).toEqual([])
})

test("a question for the site's folder is enough, and then such a try breaks nothing", async () => {
  const { origin, handle, attempt } = await site()
  handle.close()
  origin.clearSiteData()
  origin.opfs.handle(new OpfsClient("new"))
  expect(await attempt()).toBe(GONE)
  expect(origin.opfs.originBroken).toBe(false)
})
