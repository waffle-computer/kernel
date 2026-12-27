/** The name of a service in the file tree, with the core in Rust: one call makes the file and gives it to the socket. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Errno as Code } from "../../../../../kernel/core.ts"
import { LocalListeners } from "../../../../../kernel/page/api/network/local.ts"
import { Directories } from "../../../../../kernel/page/own/directories.ts"
import { SocketFileInRust } from "../../../../../kernel/page/own/network/socket-file-in-rust.ts"
import type { RuntimeLocalListener } from "../../../../../kernel/page/types/network.ts"
import { type Connection, Outside } from "../../../../../kernel/sockets/outside.ts"
import { NetErrno, USER } from "../../../core.ts"
import { isInRust } from "../../../core/files.ts"
import { chooseForFile } from "../../../scene.ts"
import { InTypeScript } from "../../in-typescript.ts"
import { machineOf } from "../life/machine.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
const FOLDER = "/tmp"
const PATH = `${FOLDER}/service`
const ROOT = { pid: 7, uid: 0, gid: 0 }
const NOBODY = { pid: 7, uid: USER, gid: USER }
const inTypeScript = new InTypeScript()
const ends: (() => unknown)[] = []
afterEach(async () => {
  inTypeScript.end()
  for (const end of ends.splice(0).toReversed()) await end()
})

async function world() {
  const { kernel, files, core, beside } = machineOf()
  const { system } = beside
  const changes = spyOn(kernel, "change")
  ends.push(() => changes.mockRestore())
  inTypeScript.watch(files)
  const directories = new Directories(files)
  const outside = await Outside.start(kernel, { core })
  ends.push(() => outside.stop())
  const local = new LocalListeners(outside, files, () => Promise.resolve(directories))
  const directory = await directories.hold(FOLDER)
  const listen = (credentials = ROOT): Promise<RuntimeLocalListener> =>
    local.listen({ directory, name: "service", credentials })
  /** What TypeScript has done for the page since. */
  const made = (): readonly unknown[] => inTypeScript.made().concat(changes.mock.calls.map(String))
  const place = { directory, name: "service", uid: 0, gid: 0 }
  const file = () => SocketFileInRust.at(files, files.inRust!, directories, place)
  return { directories, file, listen, made, outside, system }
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
