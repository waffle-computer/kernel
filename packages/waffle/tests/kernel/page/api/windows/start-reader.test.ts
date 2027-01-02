/** The calls for pixels wait until the page has started. A start that fails is what they tell, as all calls about files do. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RuntimeFilesystem } from "../../../../../kernel/page/types/files.ts"
import { chooseForFile } from "../../../scene.ts"
import { failureOf } from "../catalog/world.ts"
import { machineOf } from "../life/machine.ts"
import { image } from "../pixels/files.ts"
import { startLater } from "../start-later.ts"

await chooseForFile(afterAll)

const OVER = { message: "Runtime is disposed" }
const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end()
})
function starting() {
  const { runtime, resolve, reject } = startLater({})
  ends.push(() => {
    // The end waits for a start that is still going on.
    reject(new Error("the test is over"))
    return runtime.dispose()
  })
  return { runtime, filesystem: runtime.filesystem, resolve, reject }
}
/** What each call that needs the reader says. A port that comes after all is closed. */
function failuresOf(filesystem: RuntimeFilesystem): Promise<unknown[]> {
  const connecting = filesystem.createReadRectsPort()
  connecting.then((port) => port.close()).catch(() => {})
  const calls = [
    connecting,
    filesystem.readRects({ ...image, handle: 1 }),
    filesystem.openReadFileHandle("/image"),
  ]
  return Promise.all(calls.map(failureOf))
}

test("a start that fails is the reason of waiting and of later calls, and closing stays quiet", async () => {
  const { filesystem, reject } = starting()
  const waiting = failuresOf(filesystem)
  const reason = new Error("no room")
  reject(reason)
  for (const failure of await waiting) expect(failure).toBe(reason)
  expect(await failureOf(filesystem.ready())).toBe(reason)
  for (const failure of await failuresOf(filesystem)) expect(failure).toBe(reason)
  await filesystem.closeReadFileHandle(1)
})
test("the end of the runtime ends calls that wait for its start, although that goes on", async () => {
  const { runtime, filesystem, resolve } = starting()
  const waiting = failuresOf(filesystem)
  const ended = runtime.dispose()
  for (const failure of await waiting) expect(failure).toMatchObject(OVER)
  resolve(machineOf())
  await ended
  for (const failure of await failuresOf(filesystem)) expect(failure).toMatchObject(OVER)
  await filesystem.closeReadFileHandle(1)
})
test("a port that is asked for before the start comes after it", async () => {
  const { filesystem, resolve } = starting()
  let isThere = false
  const connecting = filesystem.createReadRectsPort().then((port) => {
    isThere = true
    return port
  })
  await Bun.sleep(5)
  expect(isThere).toBe(false)
  resolve(machineOf())
  const port = await connecting
  expect(port).toBeInstanceOf(MessagePort)
  port.close()
})
