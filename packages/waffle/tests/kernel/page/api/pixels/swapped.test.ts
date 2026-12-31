/**
 * Something else takes the place of a file after the page has looked at it and before it opens it. That is refused, and afterwards
 * all is as if the page had never tried: also when another Worker has the lock for long at any step of the open.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { openPixelFile } from "../../../../../kernel/page/api/pixels/source.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { Device } from "../../../../../kernel/abi/file-calls.ts"
import { Access, T, TERMINAL_BASE } from "../../../../../kernel/tables/layout.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { PTY_MAJOR, Y as TerminalRow } from "../../../../../kernel/tables/terminal.ts"
import { Ioctl, PtyFlag } from "../../../../../kernel/tables/termios.ts"
import { Core } from "../../../core/builds.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../../../scene.ts"
import { aroundSteps } from "../../after-look.ts"
import type { Beside } from "../../beside.ts"
import { ProgramCalls } from "../../program-calls.ts"
import { put, type SourcePage, sourcePage } from "./source-page.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const never = new AbortController().signal
const [FILE, LINK] = ["/tmp/image", "/tmp/link"] as const
/** What comes in the place of the file, and a link to it. */
const [NEXT, LEADS] = ["/tmp/next", "/tmp/leads"] as const
const OTHER = "/tmp/other"
const BYTES = new Uint8Array(100).fill(7)
const SIZE = BYTES.length
/** Longer than the page looks at a taken lock in one step. */
const HELD_MS = 2
/** The lock is taken with the swap, before the first step of the open. The other times count the steps of the core from there. */
const WITH_SWAP = -1
/** So many steps at least has any open in the build that stops at each. */
const FEW_STEPS = 10
const FIRST_TERMINAL = 0
/** The most that a request to a terminal has at its address. */
const IOCTL_BYTES = 60

const ends: SourcePage[] = []
afterEach(async () => {
  for (const source of ends.splice(0)) await source.end()
})

type Root = Beside["root"]
interface Way {
  readonly path: string
  prepare(root: Root): void
  swap(root: Root): number
}
const WAYS: Readonly<Record<string, Way>> = {
  "under its name": {
    path: FILE,
    prepare() {},
    swap: (root) => root.rename(NEXT, FILE),
  },
  "behind a link": {
    path: LINK,
    prepare(root) {
      root.symlink(FILE, LINK)
      root.symlink(NEXT, LEADS)
    },
    swap: (root) => root.rename(LEADS, LINK),
  },
}
/** What stays at both paths. */
const nothing = (): number => 0

/** Swaps something once the page has looked, and has the lock at one step after that. */
class Rival {
  /** How often the page has given a file back. */
  closes = 0
  /** Whether it has had the lock in the last open, and whether that had as many steps. */
  held = false
  isReached = false
  private swap: (() => number) | undefined
  private left = Infinity
  private free = Promise.resolve()

  private constructor(private readonly source: SourcePage) {}

  static async beside(source: SourcePage): Promise<Rival> {
    const rival = new Rival(source)
    const { files } = await source.page.started
    aroundSteps(files, (step) => {
      const answer = step()
      if (answer !== BLOCK) rival.looked()
      return answer
    })
    source.watch.onStep = () => rival.step()
    const close = files.close.bind(files)
    files.close = (handle) => {
      const errno = close(handle)
      if (errno === 0) rival.closes++
      return errno
    }
    return rival
  }
  /** Answers the size of the file, or the error. No file is open after that. */
  async open(path: string, swap: () => number, holdAt = Infinity): Promise<unknown> {
    this.swap = swap
    this.left = holdAt
    this.held = this.isReached = false
    this.closes = 0
    const opening = openPixelFile(this.source.page, path, never)
    const answer: unknown = await opening.catch((error: unknown) => error)
    this.left = Infinity
    await this.free
    expect(this.swap).toBeUndefined()
    if (answer instanceof Error) return answer
    const file = await opening
    const size = await file.size(never)
    await file.close()
    return size
  }
  private looked(): void {
    const { swap } = this
    if (!swap) return
    expect(swap()).toBe(0)
    this.swap = undefined
    if (this.left === WITH_SWAP) this.hold()
  }
  private step(): void {
    if (this.swap || this.left === WITH_SWAP) return
    if (this.left-- === 0) this.hold()
  }
  private hold(): void {
    this.isReached = true
    this.left = Infinity
    const { lock } = this.source
    // The page itself has it at some steps.
    if (!lock.tryTake()) return
    this.held = true
    const { promise, resolve } = Promise.withResolvers<void>()
    this.free = promise
    setTimeout(() => {
      lock.drop()
      resolve()
    }, HELD_MS)
  }
}

async function begin() {
  const source = await sourcePage()
  ends.push(source)
  await put(source, OTHER, BYTES)
  const rival = await Rival.beside(source)
  // The page has its process from here on.
  expect(await rival.open(OTHER, nothing)).toBe(SIZE)
  return { source, rival, root: source.beside.root }
}
type Scene = Awaited<ReturnType<typeof begin>>

function clear(root: Root): void {
  for (const path of [FILE, LINK, NEXT, LEADS]) {
    const errno = root.unlink(path)
    if (errno !== 0 && errno !== -StoreErrno.NOENT) throw new Error(`${path} stays: ${errno}`)
  }
}
/** Has the lock at one step after the other, until the open has no more of them. All is as before each time. */
async function atEachStep(
  { source, rival, root }: Scene,
  { path, prepare, swap }: Way,
  make: ((root: Root) => void) | undefined,
  look: (answer: unknown, closes: number) => void,
): Promise<void> {
  let [steps, times] = [0, 0]
  for (let holdAt = WITH_SWAP; ; holdAt++) {
    clear(root)
    root.put(FILE, BYTES, 0o666)
    root.symlink(FILE, NEXT)
    if (make) {
      expect(root.unlink(NEXT)).toBe(0)
      make(root)
    }
    prepare(root)
    const before = source.everythingOpen
    const answer = await rival.open(path, make ? () => swap(root) : nothing, holdAt)
    const where = `with the lock taken at step ${holdAt}`
    expect(source.everythingOpen, where).toEqual(before)
    look(answer, rival.closes)
    if (!rival.isReached) break
    steps++
    if (rival.held) times++
  }
  expect(times).toBeGreaterThan(0)
  if (chosen === Core.CHECKED) expect(steps).toBeGreaterThan(FEW_STEPS)
}

inRust("a device that is there before is not even opened", async () => {
  const { source, rival, root } = await begin()
  root.device(NEXT, Device.NULL)
  const before = source.everythingOpen
  expect(await rival.open(NEXT, nothing)).toMatchObject({ errno: Errno.EINVAL })
  expect(rival.closes).toBe(0)
  expect(source.everythingOpen).toEqual(before)
})

for (const [where, way] of Object.entries(WAYS)) {
  inRust(`a pipe ${where} is refused, and whoever waits to write to it sleeps on`, async () => {
    const { source, rival, root } = await begin()
    root.put(FILE, BYTES, 0o666)
    expect(root.mkfifo(NEXT, 0o666)).toBe(0)
    way.prepare(root)
    expect(() => source.beside.user.open(NEXT, { access: Access.Write })).toThrow("waits")
    const before = source.everythingOpen
    expect(before.join("\n")).toContain("on the list for a reader: FIFO")
    const answer = await rival.open(way.path, () => way.swap(root))
    expect(answer).toMatchObject({ errno: Errno.EINVAL })
    expect(source.everythingOpen).toEqual(before)
    expect(rival.closes).toBe(0)
    expect(await rival.open(OTHER, nothing)).toBe(SIZE)
    expect(source.everythingOpen).toEqual(before)
  })

  inRust(
    `a pipe ${where} is never open, whoever has the lock meanwhile`,
    async () => {
      const make = (root: Root): void => expect(root.mkfifo(NEXT, 0o666)).toBe(0)
      await atEachStep(await begin(), way, make, (answer, closes) => {
        expect(answer).toMatchObject({ errno: Errno.EINVAL })
        expect(closes).toBe(0)
      })
    },
    ALL_STEPS_HANG_MS,
  )

  inRust(
    `a pipe without a name ${where} is given back once, whoever has the lock meanwhile`,
    async () => {
      const scene = await begin()
      const { beside } = scene.source
      const { task } = beside.user
      const [readEnd] = beside.world.by.pipe(task)
      const make = (root: Root): void => root.symlink(`/proc/${task.pid}/fd/${readEnd}`, NEXT)
      await atEachStep(scene, way, make, (answer, closes) => {
        expect(answer).toMatchObject({ errno: Errno.EINVAL })
        expect(closes).toBe(1)
      })
    },
    ALL_STEPS_HANG_MS,
  )

  inRust(
    `a device ${where} is given back once, whoever has the lock meanwhile`,
    async () => {
      const make = (root: Root): void => root.device(NEXT, Device.NULL)
      await atEachStep(await begin(), way, make, (answer, closes) => {
        expect(answer).toMatchObject({ errno: Errno.EINVAL })
        expect(closes).toBe(1)
      })
    },
    ALL_STEPS_HANG_MS,
  )

  inRust(
    `a terminal ${where} is given back once and is nobody's, whoever has the lock meanwhile`,
    async () => {
      const scene = await begin()
      const { beside } = scene.source
      const { words } = beside.world.kernel
      const program = new ProgramCalls(beside.world, beside.user.task)
      expect(program.call("tty_openpt", PtyFlag.NOCTTY)).toBe(0)
      const unlock = [Ioctl.TIOCSPTLCK, new Uint8Array(IOCTL_BYTES)] as const
      expect(program.call("tty_ioctl", program.word(), ...unlock)).toBe(0)
      const row = TERMINAL_BASE + FIRST_TERMINAL * T.WORDS
      const make = (root: Root): void => root.device(NEXT, PTY_MAJOR + FIRST_TERMINAL)
      await atEachStep(scene, way, make, (answer, closes) => {
        expect(answer).toMatchObject({ errno: Errno.EINVAL })
        expect(closes).toBe(1)
        expect(words[row + TerminalRow.Session]).toBe(0)
      })
    },
    ALL_STEPS_HANG_MS,
  )

  inRust(
    `a file that stays ${where} opens, whoever has the lock meanwhile`,
    async () => {
      await atEachStep(await begin(), way, undefined, (answer, closes) => {
        expect(answer).toBe(SIZE)
        expect(closes).toBe(1)
      })
    },
    ALL_STEPS_HANG_MS,
  )
}
