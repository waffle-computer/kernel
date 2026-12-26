/** Programs that the page loads when somebody wants them. */
import { expect, test } from "bun:test"
import { ETXTBSY } from "../../../../kernel/abi/wire.ts"
import { Pending } from "../../../../kernel/late/pending.ts"
import { isSameSource, sourceOf } from "../../../../kernel/late/source.ts"
import { Errno, Files, InodeField, NONE, PAGE_OWNER, SOURCE_WORDS } from "../../core.ts"
import { sceneOf } from "../../scene.ts"
import type { World as Scene } from "../../world.ts"
import { clear, later, put } from "./changes.ts"
import { patient } from "./other-process.ts"
import { ending, LOOKED_AT, ONE, OTHER, SYSTEM, TWO } from "./programs.ts"
import { COMMAND, EXECS, HANG_MS, NOTHING, SPAWNS, type World, world } from "./world.ts"

const SYSTEM_BYTES = ending(SYSTEM)
/** What the page says of a program before it has loaded it. */
const UNKNOWN = { source: new Int32Array(SOURCE_WORDS).fill(1), size: 1 }
interface PageWorld extends World {
  /** What brings the contents. */
  readonly page: Files
  readonly scene: Scene
  /** Another folder, in which `one` is a file of the page. It awaits what `known` stands for, or something unknown. */
  folder(known?: Known): Promise<string>
}
interface Known {
  readonly source: Int32Array
  readonly size: number
}
const known = async (bytes: Uint8Array): Promise<Known> => ({
  source: await sourceOf(bytes),
  size: bytes.length,
})
/** Nobody knows more of the program in `one` than that the page has it. After somebody has asked, it is `loaded`. */
async function pageWorld(loaded: Uint8Array): Promise<PageWorld> {
  const made = await world()
  const { host, other, kernel } = made
  const { files } = host
  const scene = await sceneOf(host)
  const page = new Files(host.kernel.memory, host.kernel.at, PAGE_OWNER + 1)
  let dir = ""
  const contents = async (source: Int32Array): Promise<Uint8Array> => {
    if (!isSameSource(source, UNKNOWN.source))
      return isSameSource(source, await sourceOf(ONE)) ? ONE : TWO
    const { source: right, size } = await known(loaded)
    scene.make([later(`${dir}/one`, right, size)])
    // Whoever has asked looks again, and asks for the right one.
    return new Uint8Array(0)
  }
  const pending = new Pending(kernel, page, { contents }, (ino, source, bytes) =>
    page.patient(() => page.fillContents(ino, source, bytes)),
  )
  files.questions.tell = (question) => pending.ask(question)
  let count = 0
  const folder = async ({ source, size }: Known = UNKNOWN): Promise<string> => {
    dir = `/work/page-${count++}`
    await put(other, dir)
    await patient(() => other.unlink(`${dir}/one`))
    scene.make([later(`${dir}/one`, source, size)])
    return dir
  }
  return { ...made, page, scene, folder }
}
/** Whether something else still stands for the bytes of the program at `path`. */
const isElsewhere = (scene: Scene, path: string): boolean => {
  const { store, at } = scene
  return store[at.inode + scene.rowOf(path) * InodeField.WORDS + InodeField.AUX] !== 0
}

test.each([
  ["a program of its own", ONE, LOOKED_AT, false],
  ["a copy of a program of the system", SYSTEM_BYTES, SYSTEM, true],
])(
  "the page loads %s when it is first started, and only then says how long it is",
  async (_what, bytes, end, staysThere) => {
    const { run, scene, folder, isClean } = await pageWorld(bytes)
    for (const [, path] of [COMMAND, EXECS, SPAWNS]) {
      const dir = await folder()
      expect(await run(dir, path, NOTHING, 0)).toBe(end)
      // The image has the bytes of its own programs, so the file needs none.
      expect(isElsewhere(scene, `${dir}/one`)).toBe(staysThere)
      await isClean()
    }
  },
  HANG_MS,
)
test.each([
  ["has started before", true],
  ["nobody has started", false],
])(
  "at any step the page puts another program into the file of one that %s",
  async (_what, isStarted) => {
    const [first, second] = await Promise.all([known(ONE), known(TWO)])
    const { run, page, scene, other, folder, isClean } = await pageWorld(ONE)
    const ends = new Set<number>()
    for (let step = 0; !ends.has(NONE); step++) {
      const dir = await folder(first)
      const path = `${dir}/one`
      if (isStarted) expect(await run(dir, path, NOTHING, 0)).toBe(LOOKED_AT)
      else await page.patient(() => page.fillContents(scene.rowOf(path), first.source, ONE))
      expect(isElsewhere(scene, path)).toBe(false)
      const replaces = (): number => scene.tryMaking(later(path, second.source, second.size))
      ends.add(await run(dir, "l", replaces, step))
      if (!ends.has(NONE)) expect(await run(dir, path, NOTHING, 0)).toBe(OTHER)
      await clear(other, dir)
      await isClean()
    }
    expect([OTHER, LOOKED_AT, ETXTBSY, Errno.NOEXEC, NONE]).toEqual(
      expect.arrayContaining(Array.from(ends)),
    )
    expect(ends.has(OTHER)).toBe(true)
  },
  HANG_MS,
)
