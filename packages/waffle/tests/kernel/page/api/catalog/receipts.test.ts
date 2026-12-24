/** The option `preparedReceipts`: what it refuses, and which programs the Workers know because of it. */
import { afterEach, expect, test } from "bun:test"
import {
  WAFFLIFY_REVISION,
  type PreparedReceipt,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { receiptsOf, vouchForAll } from "../../../../../kernel/page/api/catalog/receipts.ts"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { FOREIGN } from "../../../../../kernel/late/vouched.ts"
import { NONE } from "../../../core.ts"
import { bytesOf, endWorlds, failureOf, receiptFor, World } from "./world.ts"

const FIRST = bytesOf("first")
const SECOND = bytesOf("second one")
afterEach(endWorlds)

const start = (preparedReceipts: unknown): World =>
  new World({}, { preparedReceipts: preparedReceipts as readonly PreparedReceipt[] })
/** The numbers by which a Worker knows these programs. */
async function numbersIn({ runtime, image }: World): Promise<readonly number[]> {
  await runtime.programs.ready
  return Promise.all([FIRST, SECOND].map((bytes) => image.vouched.numberOf(bytes)))
}

test("Workers know the programs of the option once the runtime has started", async () => {
  expect(await numbersIn(start([await receiptFor(SECOND), await receiptFor(FIRST)]))).toEqual([
    1, 0,
  ])
})
test("a runtime without the option knows none, also after one with it", async () => {
  await numbersIn(start([await receiptFor(FIRST)]))
  await endWorlds()
  expect(await numbersIn(new World())).toEqual([NONE, NONE])
  await endWorlds()
  expect(await numbersIn(start([]))).toEqual([NONE, NONE])
})
test("a receipt that is no good fails the call, before anything starts", async () => {
  const good = await receiptFor(FIRST)
  const refused: readonly (readonly [unknown, string])[] = [
    [good, "preparedReceipts must be an array"],
    [null, "preparedReceipts must be an array"],
    [[good, null], "Invalid prepared program receipt: it must be an object"],
    [[{ ...good, source: undefined }], "source must be an object"],
    [[{ ...good, output: { ...good.output, sha256: "abc" } }], "must be a lowercase SHA-256"],
    [[{ ...good, revision: WAFFLIFY_REVISION - 1 }], "Rebuild the program package"],
  ]
  for (const [receipts, message] of refused) expect(() => start(receipts)).toThrow(message)
})
test("two receipts for one program have to say the same", async () => {
  const one = await receiptFor(FIRST)
  const other = { ...one, source: { ...one.source, bytes: one.source.bytes + 1 } }
  const { sha256 } = one.output
  expect(() => start([one, other])).toThrow(`Conflicting prepared receipts for output ${sha256}`)
  expect(await numbersIn(start([one, structuredClone(one)]))).toEqual([0, NONE])
})
test("a change of the array or of a receipt after the call means nothing", async () => {
  const receipt = structuredClone(await receiptFor(FIRST))
  const receipts = [receipt]
  const world = start(receipts)
  receipts.push(await receiptFor(SECOND))
  Object.assign(receipt.output, await receiptFor(SECOND).then(({ output }) => output))
  expect(await numbersIn(world)).toEqual([0, NONE])
})
test("one of the system's own programs needs no number more", async () => {
  const entry = { name: "one", source: await sourceOf(FIRST), paths: ["/bin/one"], at: 0 }
  const image = new SystemImage({
    entries: [{ ...entry, size: FIRST.length }],
    bytes: new SharedArrayBuffer(0),
  })
  vouchForAll(image, receiptsOf([await receiptFor(FIRST), await receiptFor(SECOND)]))
  expect(await image.vouched.numberOf(FIRST)).toBe(NONE)
  expect(await image.vouched.numberOf(SECOND)).toBe(1)
})
test("more programs than the kernel can know fail the start", async () => {
  const receipt = await receiptFor(FIRST)
  const receipts = Array.from({ length: FOREIGN + 1 }, (_, index) => ({
    ...receipt,
    output: { ...receipt.output, sha256: index.toString(16).padStart(64, "0") },
  }))
  const { runtime } = start(receipts)
  expect(String(await failureOf(runtime.run("/bin/x")))).toBe(
    "RangeError: preparedReceipts has more programs than the kernel can know",
  )
  await endWorlds()
  await numbersIn(start(receipts.slice(1)))
})
