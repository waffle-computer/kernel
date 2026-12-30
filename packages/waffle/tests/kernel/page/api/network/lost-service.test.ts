/** A service whose Worker is gone. Nobody can answer its programs any more, so its listener ends without a word of the page. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { EAGAIN, ENOENT } from "../../../../../core/control/errno.ts"
import type { RuntimeLocalListener } from "../../../../../kernel/page/types/network.ts"
import { chooseForFile } from "../../../scene.ts"
import type { FileRuntime } from "../files/file-runtime.ts"
import { endAll, start } from "../rooted/product.ts"
import { Program, type Stream } from "./program.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const FOLDER = "/run/app"
const PATH = `${FOLDER}/service`
const credentials = { pid: 7, uid: 1000, gid: 1000 }

async function world() {
  const all = await start()
  await all.filesystem.mkdirp(FOLDER)
  await all.filesystem.chmod(FOLDER, 0o777)
  return { ...all, program: new Program(all) }
}
async function listen({ runtime, filesystem }: FileRuntime): Promise<RuntimeLocalListener> {
  const network = await runtime.network()
  const { handle: directory, release } = await filesystem.directoryHandle(FOLDER)
  try {
    return await network.listenLocal({ directory, name: "service", credentials })
  } finally {
    release()
  }
}
async function endOf(stream: Stream): Promise<Uint8Array | number> {
  let came = stream.read()
  while (came === -EAGAIN) {
    await Bun.sleep(1)
    came = stream.read()
  }
  return came
}
const moved = ({ port }: RuntimeLocalListener): MessagePort =>
  structuredClone(port, { transfer: [port] })

test("a service that is gone takes its connections and its name with it, and another one can come", async () => {
  const all = await world()
  const { program, filesystem, open } = all
  // What the page's network keeps for itself is there after the first one.
  await (await listen(all)).close()
  await filesystem.sync()
  const before = open()
  const port = moved(await listen(all))
  const met = new Promise((resolve) => (port.onmessage = resolve))
  const stream = program.connected(PATH)
  await met
  port.close()
  const left = await endOf(stream)
  expect(typeof left === "number" ? left : left.length).toBeLessThanOrEqual(0)
  while (await filesystem.stat(PATH)) await Bun.sleep(1)
  expect(program.connect(PATH)).toBe(-ENOENT)
  stream.close()
  await (await listen(all)).close()
  await filesystem.sync()
  expect(open()).toBe(before)
})
test("a listener that has closed hears nothing of its port any more", async () => {
  const all = await world()
  const listener = await listen(all)
  const port = moved(listener)
  await listener.close()
  const next = await listen(all)
  port.close()
  await Bun.sleep(5)
  expect(await all.filesystem.stat(PATH)).toMatchObject({ kind: "socket" })
  await next.close()
})
