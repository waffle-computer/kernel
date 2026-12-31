/** `readAt` of a listener's service over a part that a program has mapped, so the newest bytes are in a memory beside the store. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Access } from "../../../../../../kernel/tables/layout.ts"
import { isInRust } from "../../../../core/files.ts"
import { chooseForFile } from "../../../../scene.ts"
import { PAGE } from "../../../api/pixels/mapper.ts"
import { put } from "../../../api/pixels/source-page.ts"
import { codeOf, encoder, endAfter, FOLDER, isWaiting, patternOf, textOf, world } from "./world.ts"

await chooseForFile(afterAll)
endAfter(afterEach)

const testInRust = test.skipIf(!isInRust())
const NAME = "image"
const PATH = `${FOLDER}/${NAME}`
/** The second page of WebAssembly is mapped, and the file goes on behind it. */
const CONTENTS = patternOf(2 * PAGE + 100)
const NEWEST = encoder.encode("newest")
const AT = 200

/** The service has an ID for a file, and a program has mapped a part of the file and written there. */
async function scene() {
  const made = await world()
  const { listener, place, source } = made
  await put(source, PATH, CONTENTS)
  const { mapper } = source
  const program = made.beside.programIn(mapper.task.slot)
  const fd = program.open(PATH, { access: Access.Read | Access.Write })
  const mapped = await mapper.map(fd, PAGE)
  const transfers = listener()
  const id = await transfers.openFile(place(NAME))
  mapped.take()
  mapped.home.set(NEWEST, AT)
  mapped.release()
  return { id, mapped, transfers }
}

testInRust("a service reads what a program has written into its mapping", async () => {
  const { id, transfers } = await scene()
  const read = await transfers.readAt(id, BigInt(PAGE + AT), NEWEST.length)
  expect(textOf(read)).toBe("newest")
  // Around both of its ends the bytes are in the store.
  const expected = CONTENTS.slice()
  expected.set(NEWEST, PAGE + AT)
  const all = await transfers.readAt(id, 0n, CONTENTS.length + 1)
  expect(Buffer.compare(all, expected)).toBe(0)
})
testInRust(
  "a service waits while the program holds the part, and gets what is there then",
  async () => {
    const { id, mapped, transfers } = await scene()
    mapped.take()
    const reading = transfers.readAt(id, BigInt(PAGE + AT), NEWEST.length)
    expect(await isWaiting(reading)).toBe(true)
    // What isn't mapped is no part of that.
    expect(await transfers.readAt(id, 0n, 10)).toEqual(CONTENTS.slice(0, 10))
    mapped.home.set(encoder.encode("latest"), AT)
    mapped.release()
    expect(textOf(await reading)).toBe("latest")
  },
)
testInRust("a listener that closes doesn't wait for a part that the program holds", async () => {
  const { id, mapped, transfers } = await scene()
  mapped.take()
  const reading = codeOf(() => transfers.readAt(id, BigInt(PAGE + AT), NEWEST.length))
  expect(await isWaiting(reading)).toBe(true)
  await transfers.end()
  expect(await reading).toBe("ECANCELED")
  mapped.release()
})
