/** A program's own `fd_write`, for which the disk brings a page only after the write has asked for a save. */
import { afterAll, expect, test } from "bun:test"
import { Open } from "../../../../kernel/abi/wire.ts"
import { Errno } from "../../../../kernel/tables/layout.ts"
import { Head, LoadField, LoadState } from "../../../../kernel/tables/store.ts"
import { Cold } from "../../core/cold.ts"
import { pagesOf } from "../../core/disk-volume.ts"
import { Findings } from "../../core/findings.ts"
import { Program } from "../../core/program.ts"
import { fillText, open, writeAt } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const PATH = "/open/late"
const TEXT = 4096
/** More often it doesn't wait, unless it goes round in circles. */
const MOST_WAITS = 20

test("a write that waits for a save keeps no page that came after it had asked", () => {
  const cold = new Cold(new Findings())
  const { h, near, words } = cold
  const { wakes } = h.world
  const fd = cold.try(() => open(h, PATH, Open.CREAT))
  expect(writeAt(h, fd, 0, fillText(h, "cold"))).toBe(0)
  near.disk.commit()
  near.forget()
  const program = new Program(h)
  program.fill(7)
  program.list([TEXT, 2])
  const saves: { state: number; pages: number }[] = []
  let waits = 0
  program.onPark = () => {
    if (++waits > MOST_WAITS) throw new Error("it waits for ever")
    if (waits === 1) {
      // The disk has refused a save, and whoever tells that wakes all that wait for the disk. The page isn't there yet.
      words[Head.FULL] = Errno.NOSPC
      words[Head.FULL_AT] = words[Head.CHANGES]! - 1
      return void wakes.diskAnswered()
    }
    if (cold.isAsked) return void near.disk.serveLoads()
    if (!cold.isToSave) return
    near.forget()
    saves.push({
      state: words[cold.question + LoadField.STATE]!,
      pages: pagesOf(cold, PATH).length,
    })
    words[Head.FULL] = 0
    near.disk.commit()
    wakes.diskAnswered()
  }
  expect(program.write(fd)).toBe(0)
  expect(saves[0]).toEqual({ state: LoadState.NONE, pages: 0 })
})
