/**
 * The page brings a program of the system image up to date while others use the same path. A long one takes several steps, and
 * meanwhile somebody may rename it, install a third version, write a file of their own or bring the bytes of a page. Afterwards the
 * path has one whole file, whose number, source, length and bytes belong together, and so it is after a stop at any step once the
 * order comes again.
 */
import { afterAll, expect, test } from "bun:test"
import { RustCore } from "../../../kernel/core/core.ts"
import { ListsInRust } from "../../../kernel/core/lists-in-rust.ts"
import { Making } from "../../../kernel/core/making.ts"
import { Access, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { Errno, OpenFlag } from "../../../kernel/tables/files.ts"
import { Head, PAGE, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import { handlesOf } from "../audit/handles.ts"
import { copyInto, copyOf, restore, tablesOf } from "../compared-tables.ts"
import { Core } from "../core/builds.ts"
import { TimedCore } from "../core/checked.ts"
import { coreFile } from "../core/files.ts"
import { Image, programOf } from "../core/image.ts"
import { OwnPage } from "../core/own-page.ts"
import { buildWithSteps } from "../core/stepped.ts"
import { answering, chooseCore } from "../core/version.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../scene.ts"
import { AT_CWD, broken, makeWorld, newWorker, OTHER, type World } from "../world.ts"

const core = await chooseForFile(afterAll)
const testInRust = test.skipIf(core === Core.TYPESCRIPT)
const steps = buildWithSteps(core)
/** Everybody but the one that stops runs on the build that was asked for. Only the build with pauses can stop at each step. */
const withSteps = test.skipIf(steps === undefined)
const selected = { ...answering }
if (steps !== undefined) await chooseCore(steps, coreFile)
const stepped = { ...answering }
Object.assign(answering, selected)

const [TOOL, MOVED] = ["/open/tool", "/open/moved"]
const MODE = 0o755
/** The numbers of the versions in the image. */
const [OLD, NEW, THIRD] = [0, 1, 2]
/** To let go of the pages of the old one takes more than one step. */
const SIZES = [STEP_PAGES * PAGE + 100, 7000, 9000]
const image = new Image(SIZES.map((size, i) => programOf(size, i + 1)))
const WRITTEN = new Uint8Array(20).fill(0x77)
const USERS = "written by a user"
const NO_SOURCE = -1

/** What is known of a file, together. */
interface Seen {
  readonly ino: number
  /** The version that it says it comes from. */
  readonly source: number
  readonly size: number
  /** Whose bytes it has: a version, a user's, or how many when they are nobody's. */
  readonly bytes: number | string
}
const wholeOf = (ino: number, version: number): Seen => ({
  ino,
  source: version,
  size: SIZES[version]!,
  bytes: version,
})
/** Its bytes were brought into the store for a writer, and since then it no longer names a source. */
const oldOf = (ino: number): Seen => ({ ...wholeOf(ino, OLD), source: NO_SOURCE })
function whoseBytes(bytes: Uint8Array): number | string {
  if (Buffer.compare(bytes, WRITTEN) === 0) return USERS
  const version = image.programs.findIndex((program) => Buffer.compare(program, bytes) === 0)
  return version < 0 ? `${bytes.length} of nobody` : version
}

interface Scene {
  readonly world: World
  readonly page: OwnPage
  /** A Worker with programs, which comes between the steps of the page. */
  readonly other: World
  readonly ino: number
}
/** The old version is installed, and all its bytes are in the store because somebody had it open to write. */
function newScene(): Scene {
  const world = makeWorld(false, 3 * STEP_PAGES)
  const { kernel, at, tasks, by, root } = world
  const other = newWorker(kernel.memory, at, OTHER, tasks)
  const page = new OwnPage(world)
  image.giveTo(world)
  image.giveTo(other)
  clockOf(page).readFrom(image)
  image.install(world, TOOL, OLD)
  const fd = by.open(tasks[0]!, AT_CWD, TOOL, true, 0, Access.Read | Access.Write, 0, 0)
  expect(by.close(tasks[0]!, fd)).toBe(0)
  const { ino } = root.look(TOOL)
  const scene = { world, page, other, ino }
  expect(seen(scene, TOOL)).toEqual(oldOf(ino))
  return scene
}
function clockOf({ core: { forNotes } }: OwnPage): TimedCore {
  if (forNotes instanceof TimedCore) return forNotes
  throw new Error("no clock for the page")
}
function seen({ page, world }: Pick<Scene, "page" | "world">, path: string): Seen {
  const { ino, aux, source, size } = page.factsOf(path)
  const from = aux === 0 ? NO_SOURCE : image.find(source)
  return { ino, source: from, size, bytes: whoseBytes(world.root.read(path)) }
}
const isThere = ({ root }: World, path: string): boolean => typeof root.stat(path) !== "number"

/** The page puts the new version there. `act` runs before step `at` of that, or after all when there are fewer. Answers the steps. */
function renew({ page }: Scene, at: number, act: () => void): number {
  const clock = clockOf(page)
  let step = 0
  clock.beforeTime = () => {
    if (step++ === at) act()
  }
  const [size, source] = [SIZES[NEW]!, image.sourceOf(NEW)]
  const answer = new ListsInRust(page.core).now({
    kind: Making.LATER,
    path: TOOL,
    mode: MODE,
    size,
    source,
    isOfImage: true,
  })
  clock.beforeTime = undefined
  expect(answer).toBe(0)
  if (at >= step) act()
  return step
}
/** Lets `act` come before each step of the page and after the last one, with new files each time. */
function atEachStep(
  act: (scene: Scene, at: number) => void,
  look: (scene: Scene, at: number, steps: number) => void,
): void {
  const steps = renew(newScene(), 0, () => {})
  expect(steps).toBeGreaterThan(1)
  for (let at = 0; at <= steps; at++) {
    const scene = newScene()
    let acted = 0
    const taken = renew(scene, at, () => {
      acted++
      act(scene, at)
    })
    expect(acted).toBe(1)
    look(scene, at, taken)
    expect([at, scene.world.lockHolder, broken(scene.world)]).toEqual([at, 0, []])
  }
}

testInRust("a renewal keeps the file and has nothing open", () => {
  const scene = newScene()
  const count = handlesOf(scene.world.files).length
  renew(scene, 0, () => {})
  expect(seen(scene, TOOL)).toEqual(wholeOf(scene.ino, NEW))
  expect(handlesOf(scene.world.files).length).toBe(count)
  expect(broken(scene.world)).toEqual([])
})

testInRust("a third version meanwhile: the order that ends last has the file", () => {
  atEachStep(
    ({ other }) => image.install(other, TOOL, THIRD),
    (scene, at, steps) => {
      const version = at >= steps ? THIRD : NEW
      expect([at, seen(scene, TOOL)]).toEqual([at, wholeOf(scene.ino, version)])
    },
  )
})

testInRust("a user writes the file between two steps: that stays, without a source", () => {
  const written: number[] = []
  atEachStep(
    ({ other: { by, tasks } }, at) => {
      const fd = by.open(tasks[0]!, AT_CWD, TOOL, true, OpenFlag.TRUNC, Access.Write, 0, 0)
      expect(fd).toBeGreaterThanOrEqual(0)
      expect(by.write(tasks[0]!, fd, WRITTEN)).toBe(WRITTEN.length)
      expect(by.close(tasks[0]!, fd)).toBe(0)
      written.push(at)
    },
    (scene, at) =>
      expect([at, seen(scene, TOOL)]).toEqual([
        at,
        { ino: scene.ino, source: NO_SOURCE, size: WRITTEN.length, bytes: USERS },
      ]),
  )
  expect(written.length).toBeGreaterThan(2)
})

testInRust(
  "somebody brings the bytes of the new version too early: it is whole nevertheless",
  () => {
    const contents = { bytes: image.programs[NEW]!, source: image.sourceOf(NEW) }
    const answers: number[] = []
    atEachStep(
      ({ other, world, ino }) => {
        const filling = { row: world.rowOf(TOOL), file: ino, program: NO_PROGRAM }
        const rust = other.kernel.core
        if (!(rust instanceof RustCore)) throw new Error("no core for the bytes")
        let first = 0
        do first = rust.bringStep(0, { ...filling, first }, contents)
        while (first > 0)
        answers.push(first)
      },
      (scene, at, steps) => {
        // With all its bytes in the store it no longer needs a source.
        const source = at >= steps ? NO_SOURCE : NEW
        expect([at, seen(scene, TOOL)]).toEqual([at, { ...wholeOf(scene.ino, NEW), source }])
        // While the bytes of the old one go, it takes none of the new one.
        const isRenewing = at > 0 && at < steps
        expect([at, answers.at(-1)]).toEqual([at, isRenewing ? -Errno.IO : 0])
      },
    )
  },
)

/** Renames the old file before this step. Answers what is there afterwards. */
function renamedBefore(at: (steps: number) => number) {
  const steps = renew(newScene(), 0, () => {})
  const scene = newScene()
  renew(scene, at(steps), () => scene.other.root.rename(TOOL, MOVED))
  expect(broken(scene.world)).toEqual([])
  return scene
}
testInRust(
  "a rename before the first step: the old file is whole, and the path has a new one",
  () => {
    const scene = renamedBefore(() => 0)
    expect(seen(scene, MOVED)).toEqual(oldOf(scene.ino))
    const { ino } = scene.world.root.look(TOOL)
    expect(ino).not.toBe(scene.ino)
    expect(seen(scene, TOOL)).toEqual(wholeOf(ino, NEW))
  },
)
testInRust("a rename after the last step moves the new version", () => {
  const scene = renamedBefore((steps) => steps)
  expect(seen(scene, MOVED)).toEqual(wholeOf(scene.ino, NEW))
  expect(isThere(scene.world, TOOL)).toBe(false)
})
testInRust("a rename between two steps: the path has the whole new version", () => {
  const scene = renamedBefore(() => 1)
  const { ino } = scene.world.root.look(TOOL)
  expect(ino).not.toBe(scene.ino)
  expect(seen(scene, TOOL)).toEqual(wholeOf(ino, NEW))
})
// Each step looks for the file by its path again. The renamed one stays half renewed: the source of the new one, and other bytes.
const failsInRust = core === Core.TYPESCRIPT ? test.skip : test.failing
failsInRust("a rename between two steps: the renamed file is one whole version", () => {
  const scene = renamedBefore(() => 1)
  expect([oldOf(scene.ino), wholeOf(scene.ino, NEW)]).toContainEqual(seen(scene, MOVED))
})

class Ended extends Error {}
/** Whether the page's core ends for good at that step, or only the call does. */
const Fate = { GONE: "somebody else goes on", BROKEN: "the same one goes on" } as const
type Fate = (typeof Fate)[keyof typeof Fate]

/** Installs the new version and stops at this step. Answers who goes on, or nothing when the call was over before. */
function stopRenewal(
  { world, other }: Scene,
  step: number,
  fate: Fate,
  relic: ReturnType<typeof copyOf>,
): World | undefined {
  const { kernel, at, tasks } = world
  const live = tablesOf(world)
  let left = step
  const stop = (): void => {
    if (left-- !== 0) return
    copyInto(relic, live)
    throw new Ended()
  }
  const doomed = newWorker(
    kernel.memory,
    at,
    PAGE_OWNER,
    tasks,
    stop,
    undefined,
    undefined,
    stepped,
  )
  image.giveTo(doomed)
  try {
    image.install(doomed, TOOL, NEW)
    return undefined
  } catch (error) {
    if (!(error instanceof Ended)) throw error
  }
  if (fate === Fate.BROKEN) {
    doomed.kernel.core!.abandon()
    return doomed
  }
  copyInto(live, relic)
  // It takes over from the one that had the lock, and says how long that one's list was.
  const listed = other.lockHolder === PAGE_OWNER + 1 ? other.store[Head.UNDO] : undefined
  expect(other.kernel.core!.takeOver(PAGE_OWNER)).toBe(listed)
  return other
}

for (const fate of Object.values(Fate))
  withSteps(
    `a renewal stops at any step and ${fate}: the same order makes the same file whole`,
    () => {
      const scene = newScene()
      const { world, ino } = scene
      const live = tablesOf(world)
      const [before, relic] = [copyOf(live), copyOf(live)]
      const count = handlesOf(world.files).length
      const named = new Set<boolean>()
      let step = 0
      for (; ; step++) {
        restore(live, before)
        const next = stopRenewal(scene, step, fate, relic)
        if (!next) break
        expect([step, world.lockHolder]).toEqual([step, 0])
        const { ino: same, aux, source } = scene.page.factsOf(TOOL)
        expect([step, same, broken(world)]).toEqual([step, ino, []])
        // Until it names the new source it is all the old one.
        if (aux === 0) expect(seen(scene, TOOL)).toEqual(oldOf(ino))
        else expect(image.find(source)).toBe(NEW)
        named.add(aux !== 0)
        image.install(next, TOOL, NEW)
        expect(seen(scene, TOOL)).toEqual(wholeOf(ino, NEW))
        expect(handlesOf(world.files).length).toBe(count)
        expect(broken(world)).toEqual([])
      }
      expect(named).toEqual(new Set([false, true]))
    },
    ALL_STEPS_HANG_MS,
  )
