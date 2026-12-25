/** What the file system does with the name of a socket that a service of the page listens on. */
import { afterEach, expect, test } from "bun:test"
import { EADDRINUSE, ECONNREFUSED, ENOENT } from "../../../core/control/errno.ts"
import { toStore } from "../../../kernel/page/own/files/paths.ts"
import type { RuntimeLocalListener } from "../../../kernel/page/types/network.ts"
import { ROOT_INO } from "../../kernel/core.ts"
import type { FileRuntime } from "../../kernel/page/api/files/file-runtime.ts"
import { Program } from "../../kernel/page/api/network/program.ts"
import { endAll, start } from "../../kernel/page/api/rooted/product.ts"

afterEach(endAll)

const FOLDER = "/run/app"
const OWNER = { pid: 7, uid: 1000, gid: 1000 }

async function listen(all: FileRuntime, name: string): Promise<RuntimeLocalListener> {
  const network = await all.runtime.network()
  const directory = await all.filesystem.directoryHandle(FOLDER)
  try {
    return await network.listenLocal({ directory: directory.handle, name, credentials: OWNER })
  } finally {
    directory.release()
  }
}
async function world(): Promise<FileRuntime & { readonly program: Program }> {
  const all = await start()
  await all.filesystem.mkdirp(FOLDER)
  await all.filesystem.chmod(FOLDER, 0o777)
  return { ...all, program: new Program(all) }
}

test("a socket's file that gets another name leads to its listener, until that one closes", async () => {
  const all = await world()
  const { filesystem, program } = all
  const listener = await listen(all, "old")
  await filesystem.move(`${FOLDER}/old`, `${FOLDER}/new`)
  expect(program.connect(`${FOLDER}/old`)).toBe(-ENOENT)
  program.connected(`${FOLDER}/new`).close()
  await listener.close()
  // The listener takes away only what has the name that it made.
  expect((await filesystem.stat(`${FOLDER}/new`)) !== undefined).toBe(true)
  expect(program.connect(`${FOLDER}/new`)).toBe(-ECONNREFUSED)
})

test("a name that is a link is taken, also when the link leads nowhere, and nothing is made there", async () => {
  const all = await world()
  const { filesystem, files } = all
  expect(files.symlink("nowhere", ROOT_INO, toStore(`${FOLDER}/link`))).toBe(0)
  await expect(listen(all, "link")).rejects.toMatchObject({ errno: EADDRINUSE })
  expect(await filesystem.stat(`${FOLDER}/nowhere`)).toBeUndefined()
  await (await listen(all, "nowhere")).close()
})
