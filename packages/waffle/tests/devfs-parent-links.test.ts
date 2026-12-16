import { expect, test } from "bun:test"
import { DevfsDriver } from "../vfs/devfs.js"
import type { CallerContext, InodeId } from "../vfs/types.js"

const ROOT_CALLER: CallerContext = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

async function entriesOf(devfs: DevfsDriver, directory: InodeId) {
  const page = await devfs.readDirectory(ROOT_CALLER, directory, {}, Number.MAX_SAFE_INTEGER)
  return page.entries
}

async function expectParentLinkRoundTrips(devfs: DevfsDriver, directory: InodeId) {
  for (const entry of await entriesOf(devfs, directory)) {
    const { links } = await devfs.getParentLinks(entry.ino)
    expect(links).toHaveLength(1)
    const [link] = links
    expect(link?.parent).toBe(directory)
    expect(link?.name).toEqual(entry.name)
    const found = await devfs.lookup(ROOT_CALLER, directory, entry.name)
    expect(found?.inode.ino).toBe(entry.ino)
  }
}

test("every /dev and /dev/pts entry's parent link names the directory that lists it", async () => {
  const devfs = new DevfsDriver()
  await expectParentLinkRoundTrips(devfs, devfs.rootInode)
  const pts = await devfs.lookup(ROOT_CALLER, devfs.rootInode, new TextEncoder().encode("pts"))
  if (!pts) throw new Error("devfs lists no /dev/pts")
  const ptsEntries = await entriesOf(devfs, pts.inode.ino)
  expect(ptsEntries.map((entry) => new TextDecoder().decode(entry.name))).toContain("ptmx")
  await expectParentLinkRoundTrips(devfs, pts.inode.ino)
})
