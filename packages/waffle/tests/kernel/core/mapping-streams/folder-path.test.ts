/** A path goes through a folder of the computer, comes out of it and ends at a mapped file. */
import "../../../../kernel/core-install.ts"
import { strict as assert } from "node:assert"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { ELOOP } from "../../../../core/control/errno.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import { GoesOn } from "../../../../kernel/core/shared-numbers.ts"
import { CoreInRust, SINGLE } from "../../../../kernel/node/folder/in-rust/core.ts"
import { Left } from "../../../../kernel/node/folder/paths.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import type { RustCore } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { FOLDER, mountOutside } from "../outside.ts"
import type { Program } from "../program.ts"
import { BOTH, filled, HOME, mapped, sizeOf } from "./mapped-file.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const THROUGH = `${FOLDER}/../mapped`
/** From the directory above the folder. */
const BACK = "./d/../mapped"
const SIZE = 100
/** Whoever comes to the folder so often never gets away from it. */
const FOR_EVER = 5000

/** The mapped file, and who knows the folder. That one says how each call goes on that has come there. */
function scene(goesOn: (own: CoreInRust) => number) {
  const h = new Hand(false)
  mountOutside(h.world.files)
  const core = h.world.kernel.core as RustCore
  const own = new CoreInRust(core)
  let visits = 0
  core.inFolder = (slow, { slot }) => {
    const call = (): number => {
      assert.ok(++visits < FOR_EVER, "it comes to the folder again and again")
      assert.ok(own.arrivedAt(slot(), SINGLE))
      return goesOn(own)
    }
    for (const name of ["runtime_fs.path_truncate", "runtime_fs.path_open_mode"])
      slow[name] = call as unknown as WebAssembly.ImportValue
  }
  return { homes: mapped(SIZE, 0, h), visits: () => visits }
}
/** Out of the folder and back into it, and then to the file. */
function leavesTwice(): (own: CoreInRust) => number {
  let isBack = false
  return (own) => {
    const rest = isBack ? "./mapped" : BACK
    isBack = !isBack
    return own.leave(SINGLE, new Left(rest, 0))
  }
}
const leaves = (own: CoreInRust): number => own.leave(SINGLE, new Left("./mapped", 0))
const CALLS: Readonly<Record<string, readonly [size: number, make: (p: Program) => unknown]>> = {
  truncate: [20, (program) => program.truncate(THROUGH, 20)],
  "open that empties": [0, (program) => program.open(THROUGH, BOTH, 0, Open.TRUNC)],
}

for (const [name, [size, make]] of Object.entries(CALLS)) {
  inRust(`${name} through a folder of the computer changes a mapped file`, () => {
    const { homes, visits } = scene(leaves)
    expect(make(homes.program)).toBe(0)
    expect(visits()).toBe(2)
    expect(sizeOf(homes)).toBe(size)
    expect(homes.file.home.slice(0, SIZE + 1)).toEqual(
      Uint8Array.from([...filled(size, HOME), ...filled(SIZE + 1 - size, 0)]),
    )
    homes.over()
  })
  inRust(`${name} through a folder of the computer waits for a part in use`, () => {
    const { homes, visits } = scene(leaves)
    const waits = homes.inUse()
    expect(make(homes.program)).toBe(0)
    expect(waits()).toBe(1)
    expect(visits()).toBe(2)
    expect(sizeOf(homes)).toBe(size)
    homes.over()
  })
  inRust(`${name} finds a mapped file after two ways out of a folder`, () => {
    const { homes, visits } = scene(leavesTwice())
    expect(make(homes.program)).toBe(0)
    expect(visits()).toBe(4)
    expect(sizeOf(homes)).toBe(size)
    homes.over()
  })
  inRust(`${name} through a folder waits again for a part that is in use again`, () => {
    const { homes } = scene(leaves)
    const { file } = homes
    let waits = 0
    file.busy(Busy.Take, file.page)
    homes.onWait = () => {
      if (++waits === 2) file.busy(Busy.Release, file.page)
    }
    expect(make(homes.program)).toBe(0)
    expect(waits).toBe(2)
    expect(sizeOf(homes)).toBe(size)
    homes.over()
  })
  inRust(`${name} ends when the folder sends its path back again and again`, () => {
    const { homes } = scene(() => GoesOn.ANEW)
    expect(make(homes.program)).toBe(ELOOP)
    expect(sizeOf(homes)).toBe(SIZE)
    homes.over()
  })
}
