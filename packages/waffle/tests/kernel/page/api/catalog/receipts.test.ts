/** The option `preparedReceipts`: what it refuses, and which programs the Workers know because of it. */
import { afterAll, afterEach, expect, test } from "bun:test"
import {
  WAFFLIFY_REVISION,
  type PreparedReceipt,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { receiptsOf, vouchForAll } from "../../../../../kernel/page/api/catalog/receipts.ts"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { FOREIGN } from "../../../../../kernel/late/vouched.ts"
import { NONE } from "../../../../../kernel/tables/layout.ts"
import { bytesOf, endWorlds, failureOf, one, receiptFor, wasmOf, World } from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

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
test("later pages will know the programs of receipts, and no others", async () => {
  const [bytes, others] = [wasmOf(100), wasmOf(200)] as const
  const [first, second] = [await receiptFor(FIRST), await receiptFor(bytes)] as const
  const { runtime, remembered } = start([first])
  await runtime.programs.ready
  expect(remembered).toEqual([first.output.sha256])
  await runtime.programs.preload(one("strange", { source: async () => others }))
  expect(remembered).toEqual([first.output.sha256])
  await runtime.programs.preload(one("second", { source: async () => bytes, prepared: second }))
  expect(remembered).toEqual([first, second].map(({ output }) => output.sha256))
  // Whatever the page writes into a file by itself is not its word for that.
  await runtime.filesystem.writeFile("/tmp/copy", bytesOf("copy"), { mode: 0o755 })
  expect(remembered).toHaveLength(2)
})
test("two receipts for one program have to say the same", async () => {
  const one = await receiptFor(FIRST)
  const other = { ...one, source: { ...one.source, bytes: one.source.bytes + 1 } }
  const { sha256 } = one.output
  expect(() => start([one, other])).toThrow(`Conflicting prepared receipts for output ${sha256}`)
  expect(await numbersIn(start([one, structuredClone(one)]))).toEqual([0, NONE])
})
test("two receipts for one program can name other files of copies, and the first ones count", async () => {
  const receipt = await receiptFor(FIRST)
  const [one, other] = ["one", "other"].map((name) => [`https://a.example/${name}.fork.wasm`])
  const receipts = [receipt, { ...receipt, copies: one }, { ...receipt, copies: other }]
  const world = start(receipts)
  expect(await numbersIn(world)).toEqual([0, NONE])
  expect(world.placed).toEqual([[0, one!]])
})
test("an address of copies has to be absolute", async () => {
  const receipt = await receiptFor(FIRST)
  for (const copies of ["https://a.example/a.wasm", ["./a.wasm"], ["/a.wasm"], [""], [1], [null]])
    expect(() => start([{ ...receipt, copies }]), String(copies)).toThrow(
      "copies must be an array of absolute addresses",
    )
  for (const address of ["blob:https://a.example/1", "file:///a.wasm", "data:application/wasm,"]) {
    expect(await numbersIn(start([{ ...receipt, copies: [address] }]))).toEqual([0, NONE])
    await endWorlds()
  }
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
  const placed: (readonly [number, readonly string[]])[] = []
  const placeCopies = (...given: [number, readonly string[]]): void => void placed.push(given)
  const receipts = [
    { ...(await receiptFor(FIRST)), copies: ["https://a.example/first.fork.wasm"] },
    { ...(await receiptFor(SECOND)), copies: ["https://a.example/second.fork.wasm"] },
  ]
  vouchForAll({ image, placeCopies, remember: () => {} }, receiptsOf(receipts))
  expect(await image.vouched.numberOf(FIRST)).toBe(NONE)
  expect(await image.vouched.numberOf(SECOND)).toBe(1)
  // Its files for `fork` are the ones that the page names, also when the system has the program too.
  expect(placed).toEqual(receipts.map(({ copies }, number) => [number, copies]))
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
