/** The name of a service in the file tree, with the core in Rust: one call makes the file and gives it to the socket. */
import { Kernel } from "../../../core.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Errno as Code, USER } from "../../../../../kernel/tables/layout.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { LocalListeners } from "../../../../../kernel/page/api/network/local.ts"
import { Directories } from "../../../../../kernel/page/own/directories.ts"
import { SocketFileInRust } from "../../../../../kernel/page/own/network/socket-file-in-rust.ts"
import { ListenerFiles } from "../../../../../kernel/page/own/network/service/files.ts"
import type { RuntimeLocalListener } from "../../../../../kernel/page/types/network.ts"
import { type Connection, Outside } from "../../../../../kernel/sockets/outside.ts"
import { NetErrno } from "../../../../../kernel/tables/sockets.ts"
import { isInRust } from "../../../core/files.ts"
import { chooseForFile } from "../../../scene.ts"
import { beforeUnlink } from "../../after-look.ts"
import { InTypeScript } from "../../in-typescript.ts"
import { machineOf } from "../life/machine.ts"
import { Descriptors } from "../../own/network/listener-world.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
const FOLDER = "/tmp"
const PATH = `${FOLDER}/service`
const ROOT = { pid: 7, uid: 0, gid: 0 }
/** So often somebody is faster than the page before a test gives up. */
const MOST_CHANGES = 5
const NOBODY = { pid: 7, uid: USER, gid: USER }
const inTypeScript = new InTypeScript()
const ends: (() => unknown)[] = []
afterEach(async () => {
  inTypeScript.end()
  for (const end of ends.splice(0).toReversed()) await end()
})

async function world() {
  const { kernel, files, core, beside } = machineOf()
  const { root, system } = beside
  expect(kernel).not.toBeInstanceOf(Kernel)
  inTypeScript.watch(files)
  const directories = new Directories(files)
  const outside = await Outside.start(kernel, { core })
  ends.push(() => outside.stop())
  const local = new LocalListeners(outside, files, () => Promise.resolve(directories), {
    // Only the socket's own file is looked at here.
    filesFor: (user) =>
      new ListenerFiles(
        new Descriptors(),
        () => Promise.reject(new Error("no pixels")),
        user,
        new AbortController().signal,
      ),
    graphics: { isEligible: () => false },
  })
  const directory = await directories.hold(FOLDER)
  const listen = (credentials = ROOT): Promise<RuntimeLocalListener> =>
    local.listen({ directory, name: "service", credentials })
  /** What TypeScript has done for the page since. */
  const made = (): readonly unknown[] => inTypeScript.made()
  const place = { directory, name: "service", uid: 0, gid: 0 }
  const file = () => SocketFileInRust.at(files, files.inRust!, directories, place)
  return { directories, file, files, listen, made, outside, root, system }
}

testInRust("a service comes and goes, and TypeScript changes nothing", async () => {
  const { directories, listen, made, outside, system } = await world()
  const listener = await listen()
  expect(system.stat(PATH)).toMatchObject({ uid: 0, gid: 0, mode: 0o600 })
  await expect(listen()).rejects.toMatchObject({ errno: NetErrno.ADDRINUSE })
  await listener.close()
  expect(system.stat(PATH)).toBeLessThan(0)
  await directories.end()
  await outside.stop()
  expect(made()).toEqual([])
})

testInRust("a service of a user has no name where that user may make none", async () => {
  const { listen, system } = await world()
  await expect(listen(NOBODY)).rejects.toMatchObject({ errno: Code.ACCES })
  expect(system.stat(PATH)).toBeLessThan(0)
})

testInRust("what somebody has put in the place of the file stays", async () => {
  const { listen, system } = await world()
  const listener = await listen()
  expect(system.unlink(PATH)).toBe(0)
  expect(system.write(PATH, Uint8Array.of(1))).toBe(1)
  await listener.close()
  expect(system.stat(PATH)).toMatchObject({ size: 1 })
})

testInRust(
  "a service closes although somebody changes the mode of its file each time",
  async () => {
    const { files, listen, root, system } = await world()
    const listener = await listen()
    let tries = 0
    beforeUnlink(files, () => {
      // One that begins anew each time is over too, once nobody changes the mode any more.
      if (++tries <= MOST_CHANGES) expect(root.chmod(PATH, tries % 2 ? 0o644 : 0o600)).toBe(0)
    })
    await listener.close()
    expect(tries).toBe(1)
    expect(system.stat(PATH)).toBe(-StoreErrno.NOENT)
  },
)

testInRust("what takes the place of the file right after the look at it stays", async () => {
  const { files, listen, system } = await world()
  const replacing = [
    () => expect(system.write(PATH, Uint8Array.of(1))).toBe(1),
    () => expect(system.mkdir(PATH)).toBe(0),
    () => expect(system.symlink("/etc", PATH)).toBe(0),
  ]
  let tries = 0
  let replace = (): void => {}
  beforeUnlink(files, () => {
    tries++
    expect(system.rename(PATH, `${PATH}-${tries}`)).toBe(0)
    replace()
  })
  for (const each of replacing) {
    const listener = await listen()
    replace = each
    await listener.close()
    const kept = system.stat(PATH, false)
    expect(kept).toMatchObject({ uid: 0 })
    expect(system.rename(PATH, `${PATH}-kept-${tries}`)).toBe(0)
  }
  expect(tries).toBe(replacing.length)
})

testInRust("a service closes when somebody else has removed its file", async () => {
  const { files, listen, system } = await world()
  const rust = files.inRust!
  const folder = rust.look(FOLDER)
  if (typeof folder !== "object") throw new Error(`no look at ${FOLDER}: ${folder}`)
  const isThere = (): number => rust.isThere(PATH)
  // The second time, programs ask the page for the names that are missing there. The page never asks itself.
  for (const mark of [() => 0, () => rust.awaitNames(FOLDER, folder.stat)]) {
    expect(await files.patient(mark)).toBe(0)
    const early = await listen()
    expect(system.unlink(PATH)).toBe(0)
    await early.close()
    expect(isThere()).toBe(-StoreErrno.NOENT)

    const late = await listen()
    let isRemoved = false
    beforeUnlink(files, () => {
      if (!isRemoved) expect(system.unlink(PATH)).toBe(0)
      isRemoved = true
    })
    await late.close()
    expect(isRemoved).toBe(true)
    expect(isThere()).toBe(-StoreErrno.NOENT)
  }
})

testInRust("a service says why its file can't go", async () => {
  const { files, listen } = await world()
  const listener = await listen()
  const unlink = spyOn(files.inRust!, "unlink").mockReturnValue(-StoreErrno.IO)
  await expect(listener.close()).rejects.toMatchObject({ errno: StoreErrno.IO })
  expect(unlink).toHaveBeenCalledTimes(1)
})

testInRust("a socket that was closed gives its name to no other", async () => {
  const { file, outside, system } = await world()
  const own = await file()
  let said: unknown
  /** The next socket has the descriptor of the closed one. */
  const besideClosed = async (closed: Connection): Promise<void> => {
    await closed.close()
    const naming = async (next: Connection): Promise<void> => {
      expect(next.fd).toBe(closed.fd)
      said = await own.give(outside, closed).catch(String)
    }
    // It has no name then, so it can't listen.
    await outside.listenAt(1, naming).catch(() => {})
  }
  await outside.listenAt(1, besideClosed).catch(() => {})
  expect(said).toBe(`Error: errno ${Code.BADF}`)
  expect(system.stat(PATH)).toBeLessThan(0)
  await own.remove()
})
