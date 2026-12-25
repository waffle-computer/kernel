/**
 * An open file has the name that it was opened by, also when it has several. A move passes that on to all who have the file open,
 * in the same change. So a Worker that ends in the middle leaves the old name with the old entry, or the new one with the new.
 */
import "../../../kernel/core-install.ts"
import { expect, test } from "bun:test"
import { check, F, type Files, newStat, OpenFlag, P, ROOT_INO, StoreErrno } from "../core.ts"
import { copyOf, makeWorld, newWorker, OTHER, restore, tablesOf, WORKER } from "../world.ts"

const [FIRST, SECOND, MOVED, REPLACED] = ["/open/a", "/open/d/two", "/open/e/three", "/open/b"]
const GONE = -StoreErrno.NOENT
/** So many have the file open by its second name, and one has it by the first. */
const HOLDERS = 3

class Ended extends Error {}
/** What happens to the second name, and what the name is then. */
const ACTS: Readonly<
  Record<string, readonly [act: (files: Files) => number, after: string | number]>
> = {
  "is moved": [(files) => files.rename(ROOT_INO, SECOND, ROOT_INO, MOVED), MOVED],
  "takes the place of another file": [
    (files) => files.rename(ROOT_INO, SECOND, ROOT_INO, REPLACED),
    REPLACED,
  ],
  "goes to another file": [(files) => files.rename(ROOT_INO, REPLACED, ROOT_INO, SECOND), GONE],
  "is removed": [(files) => files.unlink(ROOT_INO, SECOND), GONE],
}

for (const [what, [act, after]] of Object.entries(ACTS))
  test(`the name of an open file ${what}, or a Worker ends at any step of that`, () => {
    const world = makeWorld()
    const { kernel, at, tasks, files } = world
    const other = newWorker(kernel.memory, at, OTHER, tasks)
    files.actFor(0, 0)
    expect(files.link(ROOT_INO, FIRST, ROOT_INO, SECOND)).toBe(0)
    const open = (path: string): number => files.open(ROOT_INO, path, OpenFlag.READ, 0)
    const one = open(FIRST)
    const handles = Array.from({ length: HOLDERS }, () => open(SECOND))
    const ino = files.inodeOf(one)
    const named = (handle: number): string | number => other.files.pathOfOpen(ino, handle)
    const isStill = (path: string): boolean => {
      const stat = newStat()
      other.files.actFor(0, 0)
      return other.files.stat(ROOT_INO, path, true, stat) === 0 && stat.row === ino
    }
    const before = copyOf(tablesOf(world))
    const met = new Set<string | number>()
    /** Whether it was over before that. */
    const endsAfter = (steps: number): boolean => {
      let left = steps
      const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
        if (left-- === 0) throw new Ended()
      })
      doomed.files.actFor(0, 0)
      try {
        expect(act(doomed.files)).toBe(0)
        return true
      } catch (error) {
        if (!(error instanceof Ended)) throw error
        return false
      }
    }
    for (let steps = 0, isOver = false; !isOver; steps++) {
      restore(tablesOf(world), before)
      isOver = endsAfter(steps)
      if (other.files.lock.takeOver(WORKER + 1)) {
        other.files.mend()
        other.files.lock.drop()
      }
      const wanted = isStill(SECOND) ? SECOND : after
      expect({ steps, names: handles.map(named) }).toEqual({
        steps,
        names: handles.map(() => wanted),
      })
      expect(named(one)).toBe(FIRST)
      // Of the files alone: a Worker holds these handles itself, and no process has them.
      expect(check(other.files)).toEqual([])
      met.add(wanted)
    }
    expect(Array.from(met)).toEqual([SECOND, after])
  })

test("the program that a start keeps has the name it was opened by, also after a move", () => {
  const { calls, files, kernel, tasks } = makeWorld()
  const { slot } = tasks[0]!
  calls.actFor(slot)
  expect(files.link(ROOT_INO, FIRST, ROOT_INO, SECOND)).toBe(0)
  const opened = files.open(ROOT_INO, SECOND, OpenFlag.PATH, 0)
  expect(calls.keepProgram(slot, opened)).toBe(0)
  const kept = kernel.fileWord(kernel.proc(slot, P.Uses) - 1, F.Target)
  files.close(opened)
  const name = (): string | number => files.pathOfOpen(files.inoOf(kept), kept)
  expect(name()).toBe(SECOND)
  expect(files.rename(ROOT_INO, SECOND, ROOT_INO, MOVED)).toBe(0)
  expect(name()).toBe(MOVED)
})
