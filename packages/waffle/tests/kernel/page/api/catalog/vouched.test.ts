/** The table of programs that the page vouches for, as the page and a Worker see it. */
import { afterAll, expect, test } from "bun:test"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { FOREIGN, makeVouched } from "../../../../../kernel/late/vouched.ts"
import { NONE } from "../../../../../kernel/tables/layout.ts"
import { SOURCE_WORDS } from "../../../../../kernel/tables/files.ts"
import { bytesOf, settle } from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const SYSTEM = bytesOf("system")
async function imageData() {
  const bytes = new SharedArrayBuffer(SYSTEM.length)
  new Uint8Array(bytes).set(SYSTEM)
  const entry = { name: "one", source: await sourceOf(SYSTEM), paths: ["/bin/one"], at: 0 }
  const entries = [{ ...entry, size: SYSTEM.length }]
  return { entries, bytes, vouched: makeVouched() }
}
const add = async ({ vouched }: SystemImage, bytes: Uint8Array): Promise<number> =>
  vouched.add(await sourceOf(bytes), bytes.length)

test("a Worker knows a program by exactly its bytes, with a number behind those of the system", async () => {
  const data = await imageData()
  const page = new SystemImage(data)
  const worker = new SystemImage(structuredClone(data))
  expect(await worker.vouched.numberOf(bytesOf("first"))).toBe(NONE)
  const added: number[] = []
  for (const text of ["first", "second", "first"]) added.push(await add(page, bytesOf(text)))
  expect(added).toEqual([1, 2, 1])
  const texts = ["first", "second", "firsT", "first ", "system"]
  const numbers = await Promise.all(texts.map((text) => worker.vouched.numberOf(bytesOf(text))))
  expect(numbers).toEqual([1, 2, NONE, NONE, NONE])
  expect([0, 1].map((number) => worker.nameOf(number))).toEqual(["one", "program 1"])
})
test("no program gets a number that the kernel does not have", async () => {
  const image = new SystemImage(await imageData())
  const size = 1
  for (let number = 1; number < FOREIGN; number++)
    expect(image.vouched.add(new Int32Array(8).fill(number), size)).toBe(number)
  expect(image.vouched.add(new Int32Array(8).fill(FOREIGN), size)).toBe(NONE)
  expect(image.vouched.add(new Int32Array(8).fill(1), size)).toBe(1)
})
const addSpare = async ({ vouched }: SystemImage, bytes: Uint8Array): Promise<void> =>
  vouched.addSpare(await sourceOf(bytes), bytes.length)
/** Adds programs of the page until no number is left. */
function fill({ vouched }: SystemImage): void {
  while (vouched.count < FOREIGN - 1)
    vouched.add(new Int32Array(SOURCE_WORDS).fill(vouched.count), 1)
}
test("a program of the page takes the number of one that only an earlier page knew, unless somebody has found that", async () => {
  const data = await imageData()
  const page = new SystemImage(data)
  const worker = new SystemImage(structuredClone(data))
  const texts = ["newest", "found", "own", "older", "oldest"]
  const earlier = texts.map(bytesOf)
  for (const bytes of earlier) await addSpare(page, bytes)
  expect(await worker.vouched.numberOf(bytesOf("found"))).toBe(2)
  expect(await add(page, bytesOf("own"))).toBe(3)
  fill(page)
  await addSpare(page, bytesOf("too late"))
  const before = worker.vouched.count
  const added: number[] = []
  for (const text of ["a", "b", "c", "d", "a"]) added.push(await add(page, bytesOf(text)))
  expect(added).toEqual([5, 4, 1, NONE, 5])
  // So a Worker looks again for a stranger that it has refused.
  expect(worker.vouched.count).toBe(before + 3)
  const numberOf = (bytes: Uint8Array): Promise<number> => worker.vouched.numberOf(bytes)
  expect(await Promise.all(earlier.map(numberOf))).toEqual([NONE, 2, 3, NONE, NONE])
  expect(await Promise.all(["a", "b", "c", "too late"].map(bytesOf).map(numberOf))).toEqual([
    5,
    4,
    1,
    NONE,
  ])
})
/** Lets something happen when a Worker has just seen that a row has these bytes. */
class Watched extends Int32Array {
  onSame = (): void => {}
  override every(isRight: (value: number, index: number, all: this) => unknown): boolean {
    const isSame = super.every(isRight)
    if (isSame) this.onSame()
    return isSame
  }
}
test("a number that the page gives to another program in the middle of a look is not the one that was looked for", async () => {
  const data = await imageData()
  const page = new SystemImage(data)
  const worker = new SystemImage(structuredClone(data))
  const [taken, own] = [new Watched(await sourceOf(bytesOf("taken"))), bytesOf("own")]
  await addSpare(page, bytesOf("taken"))
  fill(page)
  const other = await sourceOf(own)
  taken.onSame = () => expect(page.vouched.add(other, own.length)).toBe(1)
  // Only the look matters here. There is no number left that it could get.
  expect(worker.vouched.add(taken, "taken".length)).toBe(NONE)
  expect(await worker.vouched.numberOf(own)).toBe(1)
})
test("two Workers that find a program at once get the same number, and the page can't take it any more", async () => {
  const data = await imageData()
  const [page, one, other] = [data, structuredClone(data), structuredClone(data)].map(
    (each) => new SystemImage(each),
  )
  const bytes = bytesOf("both")
  await addSpare(page!, bytes)
  fill(page!)
  const [source, seen] = [new Watched(await sourceOf(bytes)), await sourceOf(bytes)]
  source.onSame = () => {
    source.onSame = () => {}
    expect(other!.vouched.add(seen, bytes.length)).toBe(1)
  }
  expect(one!.vouched.add(source, bytes.length)).toBe(1)
  expect(await add(page!, bytesOf("own"))).toBe(NONE)
})
test("only a stranger waits while the page looks for programs of earlier pages", async () => {
  const image = new SystemImage(await imageData())
  const [known, earlier, stranger] = ["known", "early", "other"].map(bytesOf)
  const { vouched } = image
  await add(image, known!)
  vouched.isLooking = true
  expect(await vouched.numberOf(known!)).toBe(1)
  const answers: number[] = []
  const asked = [earlier!, stranger!].map(async (bytes) =>
    answers.push(await vouched.numberOf(bytes)),
  )
  await settle()
  expect(answers).toEqual([])
  await add(image, earlier!)
  vouched.isLooking = false
  await Promise.all(asked)
  expect(answers.toSorted((one, other) => one - other)).toEqual([NONE, 2])
  expect(await vouched.numberOf(stranger!)).toBe(NONE)
})
