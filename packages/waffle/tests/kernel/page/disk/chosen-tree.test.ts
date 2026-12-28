/**
 * The two root records can lead to different trees, and with damage none of the two may be whole. A start goes by the one that has what it
 * needs. That is more than the volume itself needs: the names on the way to some folders and to the programs, see `needsOf`.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { BadFile } from "../../../store/bad-file.ts"
import { VALUE, writtenOver } from "../../../store/leaves.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { valueOf } from "../../../store/one-value.ts"
import { chooseForFile } from "../../scene.ts"
import { type Apart, LATE, only, TREES_APART } from "./apart.ts"
import { CORRUPT, DONE, imageOf, said, start } from "./used-volume.ts"

await chooseForFile(afterAll)

/** Only for a start that never ends. */
const HANG_MS = 120_000
setDefaultTimeout(HANG_MS)

const IMAGE = imageOf([])

const opens = (file: MemoryFile): Promise<string> => said(start(new MemoryFile(file), IMAGE))

/** Where damage closes the newest tree for a start, and not the older one. */
async function onlyOlderIn({ file, added }: Apart): Promise<number[]> {
  const found: number[] = []
  for (const block of added) {
    const hurt = writtenOver(new MemoryFile(file), block)
    const alone = [await opens(only(hurt, true)), await opens(only(hurt, false))]
    const started = await opens(hurt)
    expect({ block, alone, started }).toEqual({
      block,
      alone,
      started: alone.includes(DONE) ? DONE : CORRUPT,
    })
    if (alone[0] === CORRUPT && alone[1] === DONE) found.push(block)
  }
  return found
}

test.each(TREES_APART)(
  "a start opens a volume when one of its trees has what it needs: %s",
  async (_, make) => {
    expect((await onlyOlderIn(make())).length).toBeGreaterThan(0)
  },
)

/** The device doesn't give one block for so many reads, and all the rest is as before. */
function badFor(from: MemoryFile, block: number, reads: number): BadFile {
  return Object.assign(new BadFile(from), { bad: block, times: reads })
}
test.each(TREES_APART)(
  "a node that a start needs and can't read decides nothing: %s",
  async (_, make) => {
    const apart = make()
    for (const block of await onlyOlderIn(apart)) {
      const programs = await start(badFor(apart.file, block, 2), IMAGE)
      expect(valueOf(programs, LATE)).toBe(VALUE)
      expect(await said(start(badFor(apart.file, block, Infinity), IMAGE))).toBe("EIO")
    }
  },
)
