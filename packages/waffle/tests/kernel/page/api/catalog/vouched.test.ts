/** The table of programs that the page vouches for, as the page and a Worker see it. */
import { expect, test } from "bun:test"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { FOREIGN, makeVouched } from "../../../../../kernel/late/vouched.ts"
import { NONE } from "../../../core.ts"
import { bytesOf, settle } from "./world.ts"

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
