/** What a page hears of its files when two calls want the same name, and of names that are no file. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../vfs/errno.ts"
import { errnoOf, fileRuntime, type FileRuntime } from "../../kernel/page/api/files/file-runtime.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const LOCK = "/work/lock"
let made: FileRuntime | undefined
async function start(): Promise<FileRuntime> {
  made = await fileRuntime()
  await made.filesystem.ready()
  return made
}
afterEach(async () => {
  await made?.runtime.dispose()
  made = undefined
})

test("of two writes at once that want a free name, one gets it, and the other changes nothing", async () => {
  const { filesystem } = await start()
  const texts = ["first", "second"]
  const errors = await Promise.all(
    texts.map((text) => errnoOf(filesystem.writeFile(LOCK, text, { exclusive: true }))),
  )
  const winners = texts.filter((_, at) => errors[at] !== Errno.EEXIST)
  expect(winners).toHaveLength(1)
  expect(errors).toContainEqual({ answer: undefined })
  expect(await filesystem.readText(LOCK)).toBe(winners[0]!)
})
test("stat tells a directory from a link that leads nowhere", async () => {
  const { filesystem, beside } = await start()
  beside.root.symlink("nowhere", "/work/dangling")
  expect(await filesystem.stat("/work")).toMatchObject({ kind: "dir" })
  expect(await filesystem.stat("/work/dangling")).toBeUndefined()
  const link = await filesystem.stat("/work/dangling", { follow: false })
  expect(link).toMatchObject({ kind: "symlink", target: "nowhere" })
})
