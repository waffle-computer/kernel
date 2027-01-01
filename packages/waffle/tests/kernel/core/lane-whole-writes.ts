/**
 * A write into a file is one change on Linux, however large it is. In this kernel it is one up to a sixteenth of the page cache, at most
 * 4 MiB, see `long_writes.rs`. That is 1 MiB in a page that chooses no size for its cache, as here, and less when few pages are free. A
 * program behind a lane hands over more than its window holds, and that is one write all the same. Here another process writes before
 * each part of a step, and whenever the kernel has made a write.
 *
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/lane-whole-writes.ts [CASE...]`
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import {
  L,
  makeBell,
  makeLane,
  Reply,
  Special,
  Turn,
  WINDOW_START,
  WORDS_PER_ARGUMENT,
} from "../../../kernel/lane/layout.ts"
import { SHAPES } from "../../../kernel/lane/shapes.ts"
import { LAB_SIZES } from "../../../kernel/tables/store.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"
import { type Behind, Lanes, PAGE, WASI } from "./behind-lanes.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases, whileCopying } from "./findings.ts"
import { WANTED, type Writing, type Written } from "./lane-writer.ts"
import { BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"

const PATH = "/open/a"
const MEMORY_PAGES = 16
const HANG_MS = 20_000
const [MINE, OTHERS] = [0x61, 0x62]
/** What the other process writes each time. */
const LINE = new Uint8Array(10).fill(OTHERS)
/** One that fits into the window, and one that does not. */
const [SMALL, LARGE] = [100_000, 300_000]
/** So much is one change at most, with the cache that is used here. */
const STEP = (LAB_SIZES.pages / 16) * PAGE
/** The calls that a step begins and ends with. */
const PARTS = ["take_pages", "write_pages"]

const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve))
/** One `write` of a program behind a lane. `between` runs when the kernel has made one, before the program hears that. */
async function writeBehind(
  lanes: Lanes,
  behind: Behind,
  asked: Omit<Writing, "lane">,
  between: () => Promise<void>,
): Promise<Written> {
  const lane = { ...makeLane(makeBell()), window: behind.bytes.buffer as SharedArrayBuffer }
  const [words, wide] = [new Int32Array(lane.control), new BigInt64Array(lane.control)]
  const worker = new Worker(new URL("./lane-writer.ts", import.meta.url).href)
  let written: Written | undefined
  worker.onmessage = ({ data }: MessageEvent<Written>) => void (written = data)
  worker.postMessage({ lane, ...asked } satisfies Writing)
  const begun = performance.now()
  const reply = (): void => {
    words[L.Reply] = Reply.Done
    Atomics.store(words, L.Turn, Turn.Program)
    Atomics.notify(words, L.Turn)
  }
  // This is what the Worker for lanes does, for this one program.
  while (!written) {
    if (performance.now() - begun > HANG_MS) throw new Error("the write never ends")
    await turn()
    if (Atomics.load(words, L.Turn) !== Turn.Kernel) continue
    if (words[L.Import] === Special.Ahead) {
      const [at, count, total] = [0, 1, 2].map((i) => words[L.Args + i * WORDS_PER_ARGUMENT]!)
      behind.guest.send(at!, count!, total!, WINDOW_START)
      reply()
      continue
    }
    const { name } = WANTED[words[L.Import]!]!
    const args = SHAPES.get(`${WASI}.${name}`)!.wide.map((isWide, i) => {
      const at = L.Args + i * WORDS_PER_ARGUMENT
      return isWide ? wide[at / WORDS_PER_ARGUMENT]! : words[at]!
    })
    words[L.Result] = await lanes.through(behind.call(WASI, name, ...args))
    if (name === "fd_write") await between()
    reply()
  }
  worker.terminate()
  return written
}
/** All that is in the file. */
function contentOf(h: Hand): Uint8Array {
  const bytes = new Uint8Array(1 << 21)
  const { by } = h.world
  const fd = h.open(PATH)
  let length = 0
  for (;;) {
    const got = by.read(h.task, fd, bytes.subarray(length, length + 4096))
    if (got < 0) throw new Error(`read: ${got}`)
    if (got === 0) return bytes.slice(0, length)
    length += got
  }
}
/** Which bytes follow each other, and how many of each. */
function runsIn(bytes: Uint8Array): string {
  const runs: [byte: number, count: number][] = []
  for (const byte of bytes) {
    const last = runs.at(-1)
    if (last?.[0] === byte) last[1]++
    else runs.push([byte, 1])
  }
  return runs.map(([byte, count]) => `${count} ${String.fromCharCode(byte)}`).join(", ")
}
/**
 * What is in the file after one `write` of so many bytes, when another process has written a line before each part of a step, and after
 * each write that the kernel saw.
 */
async function besideOther(f: Findings, bytes: number, appends: boolean): Promise<string> {
  const lanes = new Lanes(false, LAB_SIZES.pages)
  const { h } = lanes
  const { kernel, at, tasks } = h.world
  const { by } = newWorker(kernel.memory, at, OTHER, tasks)
  const fd = h.open(PATH, { write: true, appends, flags: Open.TRUNC })
  // It has the open file too, so without `O_APPEND` both write at the same position.
  const [writer, other] = [lanes.program(), lanes.child()]
  lanes.onCall = (name) => {
    if (PARTS.includes(name)) f.equal("the other, in between", by.write(h.task, fd, LINE), 10)
  }
  const answer = await writeBehind(lanes, writer, { fd, byte: MINE, bytes }, async () => {
    f.equal("the write of the other", await lanes.through(other.write(fd, LINE)), 0)
  })
  lanes.onCall = () => {}
  f.equal("the errno and the count of the one write", answer.join(), `0,${bytes}`)
  f.isWhole(h)
  return runsIn(contentOf(h))
}
/** A line before each part of the only step, then the write, and then the line after it. */
const whole = (bytes: number): string => `20 b, ${bytes} a, 10 b`

const CASES: Cases = {
  async "an append that fits into the window stays whole"(f) {
    f.equal("the file", await besideOther(f, SMALL, true), whole(SMALL))
  },
  async "an append that is larger than the window stays whole"(f) {
    f.equal("the file", await besideOther(f, LARGE, true), whole(LARGE))
  },
  async "an append stays whole as long as it is one step"(f) {
    f.equal("the file", await besideOther(f, STEP, true), whole(STEP))
  },
  async "an append that is larger than a step lets others write between two of them"(f) {
    // The first step ends with a page, behind the line that was there when it began.
    const first = STEP - LINE.length
    const rest = `${first} a, 20 b, ${STEP + LARGE - first} a, 10 b`
    f.equal("the file", await besideOther(f, STEP + LARGE, true), `20 b, ${rest}`)
  },
  async "a write at a shared position that fits into the window stays whole"(f) {
    f.equal("the file", await besideOther(f, SMALL, false), whole(SMALL))
  },
  async "a write at a shared position that is larger than the window stays whole"(f) {
    f.equal("the file", await besideOther(f, LARGE, false), whole(LARGE))
  },
  "the large append of a program without a lane stays whole"(f) {
    const h = new Hand(false).with(makeWorld(false, LAB_SIZES.pages))
    const { kernel, at, tasks } = h.world
    const { by } = newWorker(kernel.memory, at, OTHER, tasks)
    const program = new Program(h, MEMORY_PAGES)
    const mine = h.open(PATH, { write: true, appends: true, flags: Open.TRUNC })
    const theirs = h.open(PATH, { write: true, appends: true })
    program.fill(MINE, LARGE)
    program.list([BUFFER, LARGE])
    let appended = 0
    let errno: number | undefined
    whileCopying(
      () => void (errno = program.write(mine)),
      () => {
        f.equal("the write of the other", by.write(h.task, theirs, LINE), LINE.length)
        appended++
      },
    )
    f.equal("the errno and the count of the one write", `${errno},${program.moved}`, `0,${LARGE}`)
    f.isTrue("the other has written in the middle", appended > 0)
    f.equal("the file", runsIn(contentOf(h)), `${appended * LINE.length} b, ${LARGE} a`)
    f.isWhole(h)
  },
}
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(CASES, () => false)
