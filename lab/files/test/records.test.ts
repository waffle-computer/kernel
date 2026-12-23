import { expect, test } from "bun:test"
import { contentsLeft } from "../../../packages/waffle/store/disk/index.ts"
import { NO_CUT } from "../src/shared/layout.ts"
import { PlacedRun, Record, Words } from "../src/shared/records.ts"

test("nothing is lost when the list of records grows, wherever that happens", () => {
  for (const before of [0, 1, 2, 3, 1016, 1017, 1018, 1019, 1020]) {
    const out = new Words()
    for (let i = 0; i < before; i++) out.push(Record.DROP, i)
    const placed = new PlacedRun(out)
    // Every fifth page starts a new run.
    for (let i = 0; i < 5000; i++) placed.add(3, i + Math.floor(i / 5), 100 + i, 7 * i + 1)
    const words = out.taken()
    for (let i = 0; i < before; i++) expect([words[2 * i], words[2 * i + 1]]).toEqual([Record.DROP, i])
    let seen = 0
    for (const { block, sums } of contentsLeft([words])) {
      expect(block).toBe(100 + seen)
      expect(sums.every((sum, i) => sum === 7 * (seen + i) + 1)).toBe(true)
      seen += sums.length
    }
    expect(seen).toBe(5000)
  }
})

test("contents that later records give up do not count, whatever gave them up", () => {
  let x = 1
  const r = (below: number): number => (x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0, (((x ^ (x >>> 13)) >>> 0) / 2 ** 32 * below) | 0)
  let givenUp = 0
  for (let turn = 0; turn < 300; turn++) {
    const files = new Map<number, Map<number, number>>()
    const pagesOf = (file: number): Map<number, number> => files.get(file) ?? files.set(file, new Map()).get(file)!
    const groups: Int32Array[] = []
    let block = 100
    for (let g = 0; g < 1 + r(3); g++) {
      const out = new Words()
      for (let i = 0; i < 12; i++) {
        const file = 2 + r(3)
        const kind = r(5)
        if (kind === 0) {
          out.push(Record.DROP, file)
          files.delete(file)
          continue
        }
        if (kind === 1) {
          const cut = r(4) === 0 ? NO_CUT : r(150)
          // Type and permissions, one name, a size.
          out.push(Record.INODE, file, cut, 3, 1, 1, 1)
          for (const page of Array.from(pagesOf(file).keys())) if (page >= cut) pagesOf(file).delete(page)
          continue
        }
        const placed = new PlacedRun(out)
        const first = r(150)
        const count = 1 + r(20)
        for (let page = first; page < first + count; page++) {
          placed.add(file, page, block, block * 3)
          pagesOf(file).set(page, block++)
        }
      }
      groups.push(out.taken())
    }
    const left = contentsLeft(groups).flatMap(({ block, sums }) => sums.map((sum, i) => [block + i, sum]))
    const wanted = Array.from(files.values()).flatMap((pages) => Array.from(pages.values(), (at) => [at, at * 3]))
    const byBlock = (a: number[], b: number[]): number => a[0]! - b[0]!
    expect(left.sort(byBlock)).toEqual(wanted.sort(byBlock))
    givenUp += block - 100 - wanted.length
  }
  expect(givenUp).toBeGreaterThan(1000)
})
