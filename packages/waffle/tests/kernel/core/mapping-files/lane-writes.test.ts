/** Each seed puts a busy mapping in a gap. While the writer waits, another lane in the
 * same Worker sends a different piece. Check both files against ordinary byte arrays. */
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Open, Whence } from "../../../../kernel/abi/wire.ts"
import { WINDOW_BYTES, WRITE_BYTES } from "../../../../kernel/lane/layout.ts"
import { Busy, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { chooseForFile } from "../../scene.ts"
import { broken, makeWorld, WORKER } from "../../world.ts"
import { Lanes } from "../behind-lanes.ts"
import { Dice } from "../dice.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { childOf } from "../relatives.ts"
import { expectContents, stagedWrite, waiting } from "./lane-io.ts"
import { PART, Program } from "./shared.ts"

await chooseForFile(afterAll)

const SEEDS = 6
const CACHE_PAGES = [1024, 2048, 4096]
const patterned = (bytes: number, from: number): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, i) => 1 + ((i * 7 + from) % 190))

function put(before: Uint8Array, offset: number, bytes: Uint8Array): Uint8Array {
  const expected = new Uint8Array(Math.max(before.length, offset + bytes.length))
  expected.set(before)
  expected.set(bytes, offset)
  return expected
}

async function writes(seed: number): Promise<void> {
  const dice = new Dice(seed * 7919)
  const h = new Hand(false).with(makeWorld(false, dice.of(CACHE_PAGES)))
  const fd = h.open(PATH, { flags: Open.CREAT, write: true })
  const append = h.open(PATH, { write: true, appends: true })
  const beside = h.open("/open/beside", { flags: Open.CREAT, write: true })
  const child = childOf(h, h.task, WORKER)
  const { by } = h.world
  const before = patterned(1 + dice.below(PART), seed)
  expect(by.write(h.task, fd, before)).toBe(before.length)
  const from = (1 + dice.below(3)) * PART
  const first = new File(h, fd, PART, from)
  const shared = new Program(first)
  if (dice.rarely(2)) shared.others.push(new File(h, fd, PART, from + PART, 3 * PART))
  const files = [first].concat(shared.others)
  for (const file of files) if (!dice.rarely(3)) file.run(Pages.Load)
  const lanes = new Lanes(false, h, shared.imports)
  const [program, second] = [lanes.program(), lanes.program(child)]
  const prior = new Set(broken(h.world))
  const bytes = (salt: number) =>
    patterned(WINDOW_BYTES + 1 + dice.below(WRITE_BYTES - WINDOW_BYTES), salt)

  // The first write starts beyond every mapping. It can only need the part to clear the gap.
  const at = from + files.length * PART + dice.below(PART)
  const input = bytes(seed)
  const held = dice.of(files)
  held.busy(Busy.Take, held.page)
  const answer = stagedWrite(program, fd, input, at)
  const other = bytes(seed + 1)
  try {
    expect(await waiting(lanes, answer)).toBe(true)
    expect(h.look(PATH).size).toBe(before.length)
    expect(await lanes.through(stagedWrite(second, beside, other, 0))).toBe(0)
    expect(second.out).toBe(other.length)
  } finally {
    held.busy(Busy.Release, held.page)
  }
  expect(await lanes.through(answer)).toBe(0)
  expect(program.out).toBe(input.length)
  let expected = put(before, at, input)
  await expectContents(lanes, program, fd, expected)

  const offset = from + dice.below(PART)
  expect(by.seek(h.task, fd, offset, Whence.SET)).toBe(offset)
  for (const target of [fd, append]) {
    const data = bytes(seed + target)
    const start = target === fd ? offset : expected.length
    expect(await lanes.through(stagedWrite(program, target, data))).toBe(0)
    expect(program.out).toBe(data.length)
    if (target === fd) expect(by.seek(h.task, fd, 0, Whence.CUR)).toBe(offset + data.length)
    expected = put(expected, start, data)
    await expectContents(lanes, program, fd, expected)
  }
  await expectContents(lanes, second, beside, other)
  for (const file of files) file.free()
  expect(broken(h.world).filter((one) => !prior.has(one))).toEqual([])
}

test("staged writes survive a busy gap and a second lane reusing the room", async () => {
  for (let seed = 1; seed <= SEEDS; seed++) await writes(seed)
}, 60_000)
