/** Files and names that come late: what a page brings, when, and what programs see of it. Run in browsers. */
import type { Result } from "../combined/driver.ts"
import { Errno } from "../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { ending } from "../../packages/waffle/tests/kernel/apps/one-file/programs.ts"
import { CannotBring, type Supplier } from "./pending.ts"
import { hexOf, sourceOf } from "./source.ts"
import type { MountOptions } from "../../packages/waffle/kernel/core-ts/late/volumes.ts"

const encoder = new TextEncoder()
export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))
/** When a download that nobody wants goes on for so long, nobody will stop it. */
const HANG_MS = 10_000
/** So often the page looks who still waits, before a file comes that a script holds back. */
const LOOKS = 3
/**
 * With one of these names a script waits for the page, or tells it something. The answer is always that there is no such name. They
 * are not in `asked`: a command in the background asks for its file before or after that.
 */
const Sign = {
  /** Answered when the first file is on its way and as many wait for it as the case wants. */
  BEGUN: "/later/begun",
  /** From now on the first file may come. */
  NOW: "/later/now",
  /** Answered when a download was stopped. */
  STOPPED: "/later/stopped",
} as const
const BEGUN = `[ -e ${Sign.BEGUN} ]`
const NOW = `[ -e ${Sign.NOW} ]`
const STOPPED = `[ -e ${Sign.STOPPED} ]`

/** A running system, under Bun or in a page. */
export interface Machine {
  sh(script: string): Promise<Result>
  pend(path: string, source: Int32Array, size: number, mode: number): Promise<number>
  put(path: string, bytes: Uint8Array): Promise<void>
  program(name: string): Promise<Uint8Array>
  /** Stop the downloads that nobody waits for. */
  look(): void
  running(): number
  mount(path: string, options?: MountOptions): Promise<number>
  unmount(path: string): Promise<number>
  audit(): Promise<string[]>
}

/** A page's source of files. The tests say how long it takes and what fails. */
export class Shelf implements Supplier {
  readonly bytes = new Map<number, Uint8Array | number>()
  /** Which file a source stands for. */
  private readonly ids = new Map<string, number>()
  readonly names = new Map<string, string | number>()
  asked: string[] = []
  aborted: string[] = []
  delayMs = 10
  /** The first file comes when this is settled. */
  private held: Promise<void> | undefined
  /** How many have to wait for files until these are `begun`. */
  private wanted = 1
  private waiting = 0
  private begun = Promise.withResolvers<void>()
  private now = Promise.withResolvers<void>()
  private stopped = Promise.withResolvers<void>()
  machine!: Machine
  /** The number that the next file gets. */
  nextId = 1

  clear(): void {
    this.bytes.clear()
    this.names.clear()
    this.asked = []
    this.aborted = []
    this.delayMs = 10
    this.held = undefined
    this.wanted = 1
    this.waiting = 0
    this.begun = Promise.withResolvers()
    this.now = Promise.withResolvers()
    this.stopped = Promise.withResolvers()
    this.nextId = 1
  }
  /** The first file comes only after `NOW`, and `BEGUN` waits for so many who want it. */
  hold(wanted = 1): void {
    this.held = this.now.promise
    this.wanted = wanted
  }
  /** Lets every script go on, so that a case ends that has gone wrong. */
  giveUp(): void {
    this.now.resolve()
    this.stopped.resolve()
  }
  /** The page heard of one more who waits for a file. Several may share one download. */
  noteWaiting(): void {
    this.waiting++
    this.noteBegun()
  }
  private noteBegun(): void {
    if (this.asked.length > 0 && this.waiting >= this.wanted) this.begun.resolve()
  }
  async contents(source: Int32Array, signal: AbortSignal): Promise<Uint8Array> {
    const id = this.ids.get(hexOf(source)) ?? 0
    await this.deliver(String(id), signal)
    const found = this.bytes.get(id)
    if (found instanceof Uint8Array) return found
    throw found === undefined ? new Error("nobody has it") : new CannotBring(found)
  }
  async name(path: string, signal: AbortSignal): Promise<void> {
    if (path === Sign.BEGUN) return this.begun.promise
    if (path === Sign.STOPPED) return this.stopped.promise
    if (path === Sign.NOW) return this.lookAndLetCome()
    await this.deliver(path, signal)
    const found = this.names.get(path)
    if (typeof found === "number") throw new CannotBring(found)
    if (found !== undefined) await this.machine.put(path, encoder.encode(found))
  }
  private async lookAndLetCome(): Promise<void> {
    for (let look = 0; look < LOOKS; look++) {
      this.machine.look()
      await pause(0)
    }
    this.now.resolve()
  }
  private async deliver(what: string, signal: AbortSignal): Promise<void> {
    this.asked.push(what)
    signal.addEventListener("abort", () => {
      this.aborted.push(what)
      this.stopped.resolve()
    })
    this.noteBegun()
    await (this.asked.length === 1 && this.held ? this.held : pause(this.delayMs))
  }
  /** A file of `text` that comes when it is wanted, or fails with an errno. */
  async file(
    path: string,
    text: string | Uint8Array,
    mode = 0o644,
    fails?: number,
  ): Promise<number> {
    const bytes = typeof text === "string" ? encoder.encode(text) : text
    const id = this.nextId++
    // Any eight words do that never stand for something else. A copy of a program would not be asked for with its own hash.
    const source = await sourceOf(encoder.encode(`file ${id}`))
    this.ids.set(hexOf(source), id)
    const errno = await this.machine.pend(path, source, bytes.length, mode)
    if (errno < 0) throw new Error(`${path}: ${errno}`)
    this.bytes.set(id, fails ?? bytes)
    return id
  }
}
interface Expected {
  readonly out: string
  readonly err?: string
  readonly status?: number
  readonly asked?: readonly string[]
  readonly aborted?: readonly string[]
}
export type Case = readonly [
  name: string,
  prepare: (shelf: Shelf) => unknown,
  script: string,
  expected: Expected,
  meanwhile?: (shelf: Shelf) => Promise<void>,
]

const LOOK_MS = 20
const LONG = "0123456789abcde\n".repeat(200_000)
const HELLO = "hello\n"
const file = (shelf: Shelf): Promise<number> => shelf.file("/work/a", HELLO)
const held = async (shelf: Shelf): Promise<void> => {
  shelf.hold()
  await file(shelf)
}
const heldForTwo = async (shelf: Shelf): Promise<void> => {
  shelf.hold(2)
  await file(shelf)
}
/** The page looks until it has stopped the first download. If it never does, the file comes after all, and the case is wrong. */
const lookUntilStopped = async (shelf: Shelf): Promise<void> => {
  for (let waited = 0; shelf.aborted.length === 0 && waited < HANG_MS; waited += LOOK_MS) {
    await pause(LOOK_MS)
    shelf.machine.look()
  }
  if (shelf.aborted.length === 0) shelf.giveUp()
}
/**
 * The shell says "Killed" or "Terminated" only when `wait` itself hears of the end first. With a quick end the command before
 * it does, on Linux too. So the cases do not look at that word.
 */
export const CASES: readonly Case[] = [
  ["open brings it", file, "cat a; cat a", { out: "hello\nhello\n", asked: ["1"] }],
  [
    "names, sizes and modes are there before",
    (s) => s.file("/work/a", HELLO, 0o640),
    "late stat a -- path a -- access a; [ -s a ] && echo yes",
    { out: "6 100640 1\nyes\n", asked: [] },
  ],
  [
    "names change while it is pending",
    file,
    "late link a b -- mv a c -- same b c -- stat c; rm b c",
    { out: "one system same\n6 100644 2\n", asked: [] },
  ],
  ["two want the same", file, "cat a & cat a & wait", { out: "hello\nhello\n", asked: ["1"] }],
  [
    "two names of one file",
    file,
    "late link a b; cat a & cat b & wait; rm b",
    { out: "hello\nhello\n", asked: ["1"] },
  ],
  [
    "a long one",
    (s) => s.file("/work/a", LONG),
    "sha256sum <a; wc -c <a",
    {
      out: "a6ccd06be6ea2da5a402eef6978e465bd1ee94201a4a3bc397d0457881e1d4b2  -\n3200000\n",
      asked: ["1"],
    },
  ],
  [
    "it cannot be brought",
    (s) => s.file("/work/a", HELLO, 0o644, Errno.IO),
    "cat a; echo $?; cat a; ls a",
    { out: "1\na\n", err: "cat: a: I/O error\ncat: a: I/O error\n", asked: ["1", "1"] },
  ],
  [
    "the page says why",
    (s) => s.file("/work/a", HELLO, 0o644, Errno.NOSPC),
    "cat a; echo $?",
    { out: "1\n", err: "cat: a: No space left on device\n", asked: ["1"] },
  ],
  [
    "it has another size than was said",
    async (s) => s.bytes.set(await file(s), encoder.encode("hell")),
    "cat a; echo $?",
    { out: "1\n", err: "cat: a: I/O error\n", asked: ["1"] },
  ],
  ["emptied instead of read", file, "echo new >a; cat a", { out: "new\n", asked: [] }],
  [
    "cut to nothing",
    file,
    "late truncate a 0; cat a; late truncate a 2 -- stat a",
    { out: "2 100644 1\n", asked: [] },
  ],
  ["cut in the middle", file, "late truncate a 4; cat a", { out: "hell", asked: ["1"] }],
  ["added to", file, "echo new >>a; cat a", { out: "hello\nnew\n", asked: ["1"] }],
  [
    "it is there, so O_EXCL fails",
    file,
    "set -C; echo new >a; echo $?",
    { out: "2\n", err: "/usr/bin/dash: 1: cannot create a: File exists\n", asked: [] },
  ],
  [
    "removed on the way",
    held,
    `cat a & ${BEGUN}; rm a; ${NOW}; wait $!; echo $?`,
    { out: "1\n", err: "cat: a: No such file or directory\n", asked: ["1"] },
  ],
  [
    "replaced on the way",
    held,
    `cat a & echo new >b; ${BEGUN}; late mv b a; ${NOW}; wait $!; cat a`,
    { out: "new\nnew\n", asked: ["1"] },
  ],
  [
    "written on the way",
    held,
    `cat a & ${BEGUN}; echo new >a; ${NOW}; wait $!; cat a`,
    { out: "new\nnew\n", asked: ["1"] },
  ],
  [
    "the program ends",
    held,
    `cat a & p=$!; ${BEGUN}; kill $p; wait $p 2>/dev/null; echo $?`,
    { out: "143\n", asked: ["1"], aborted: ["1"] },
    lookUntilStopped,
  ],
  [
    "it ends and another one comes",
    held,
    `cat a & p=$!; ${BEGUN}; kill $p; ${STOPPED}; cat a`,
    { out: HELLO, asked: ["1", "1"], aborted: ["1"] },
    lookUntilStopped,
  ],
  [
    "one of two ends",
    heldForTwo,
    `cat a & p=$!; cat a & ${BEGUN}; kill $p; wait $p 2>/dev/null; ${NOW}; wait`,
    { out: HELLO, asked: ["1"], aborted: [] },
  ],
  [
    "a handler runs, and open goes on",
    held,
    `late ring a ${Sign.BEGUN} ${Sign.NOW}`,
    { out: "1 hello\n", asked: ["1"] },
  ],
  [
    "a handler ends open",
    held,
    `late ring a ${Sign.BEGUN}`,
    { out: "1 Interrupted system call\n", asked: ["1"], aborted: ["1"] },
    lookUntilStopped,
  ],
  [
    "a program",
    async (s) => s.file("/work/a", await s.machine.program("echo"), 0o755),
    "./a hi; ./a you",
    { out: "hi\nyou\n", asked: ["1"] },
  ],
  [
    "a program that the page has already",
    async (s) => {
      const bytes = await s.machine.program("echo")
      await s.machine.pend("/work/a", await sourceOf(bytes), bytes.length, 0o755)
    },
    "./a hi; cp a b; ./b you; echo more >>a; late same a b -- same a a",
    { out: "hi\nyou\none system other\none system same\n", asked: [] },
  ],
  [
    "contents that nobody knows",
    async (s) => s.machine.pend("/work/a", await sourceOf(encoder.encode("lost")), 9, 0o755),
    "cat a; ./a; echo $?; echo more >>a; late stat a; echo new >a; cat a",
    {
      out: "126\n9 100755 1\nnew\n",
      err: "cat: a: I/O error\n/usr/bin/dash: 1: ./a: I/O error\n/usr/bin/dash: 1: cannot create a: I/O error\n",
      asked: ["0", "0", "0"],
    },
  ],
  [
    "a script and what runs it",
    async (s) => {
      await s.file("/work/a", "#!/work/b\necho script $1\n", 0o755)
      await s.file("/work/b", await s.machine.program("dash"), 0o755)
    },
    "./a one",
    { out: "script one\n", asked: ["1", "2"] },
  ],
  [
    "a program that cannot be brought",
    (s) => s.file("/work/a", HELLO, 0o755, Errno.IO),
    "./a; echo $?",
    { out: "126\n", err: "/usr/bin/dash: 1: ./a: I/O error\n", asked: ["1"] },
  ],
  [
    "a file for a child of posix_spawn",
    (s) => s.file("/work/in", HELLO),
    "late spawn /usr/bin/cat once in; ls",
    { out: "hello\nended 0\nin\nonce\n", asked: ["1"] },
  ],
  [
    "posix_spawn of a program from a file",
    async (s) => {
      await s.file("/work/a", await s.machine.program("cat"), 0o755)
      await s.file("/work/in", HELLO)
    },
    "late spawn ./a once in; ls",
    { out: "hello\nended 0\na\nin\nonce\n", asked: ["1", "2"] },
  ],
  [
    "posix_spawn of a program that nobody knows",
    async (s) => {
      await s.file("/work/a", ending(3), 0o755)
      await s.file("/work/in", HELLO)
    },
    "late spawn ./a once in",
    { out: "ended 3\n", asked: ["1", "2"] },
  ],
  [
    "posix_spawn gets no file",
    async (s) => s.file("/work/in", HELLO, 0o644, Errno.IO),
    "late spawn /usr/bin/cat once in; echo $?",
    { out: "I/O error\n1\n", asked: ["1"] },
  ],
  [
    "the parent ends in posix_spawn",
    async (s) => {
      s.hold()
      await s.file("/work/in", HELLO)
    },
    `late spawn /usr/bin/cat once in & p=$!; ${BEGUN}; kill $p; wait $p 2>/dev/null; echo $?`,
    { out: "143\n", asked: ["1"], aborted: ["1"] },
    lookUntilStopped,
  ],
  [
    "names that come",
    (s) => s.names.set("/later/a", HELLO),
    "cat /later/a; cat /later/a; cat /later/b; [ -e /later/c ] || echo none; cat /later/b/d",
    {
      out: "hello\nhello\nnone\n",
      err: "cat: /later/b: No such file or directory\ncat: /later/b/d: No such file or directory\n",
      asked: ["/later/a", "/later/b", "/later/c", "/later/b"],
    },
  ],
  [
    "a new file among them",
    (s) => s.names.set("/later/a", HELLO),
    "echo new >/later/n; cat /later/n; echo more >>/later/a; cat /later/a",
    { out: "new\nhello\nmore\n", asked: ["/later/n", "/later/a"] },
  ],
  [
    "a name that cannot be brought",
    (s) => s.names.set("/later/a", Errno.IO),
    "cat /later/a; echo $?",
    { out: "1\n", err: "cat: /later/a: I/O error\n", asked: ["/later/a"] },
  ],
  [
    "a program by its name",
    (s) => s.names.set("/later/run", "#!/bin/sh\necho ran $1\n"),
    "PATH=/usr/bin:/later; late chmod /later/run 755; run one",
    { out: "ran one\n", asked: ["/later/run"] },
  ],
]

/** What is wrong with one case, or nothing. */
export async function runCase(
  machine: Machine,
  shelf: Shelf,
  [, prepare, script, expected, meanwhile]: Case,
): Promise<string[]> {
  await machine.sh("rm -rf /work/* /later/[a-z]*")
  shelf.clear()
  await prepare(shelf)
  const running = machine.sh(script)
  await meanwhile?.(shelf)
  const got = await running
  while (machine.running() > 0) await pause(5)
  const seen = {
    out: got.out,
    err: got.err,
    status: got.status,
    asked: shelf.asked,
    aborted: shelf.aborted,
  }
  const want = { err: "", status: got.status, asked: shelf.asked, aborted: [], ...expected }
  const wrong = (Object.keys(seen) as (keyof typeof seen)[]).filter(
    (key) => JSON.stringify(seen[key]) !== JSON.stringify(want[key]),
  )
  return wrong
    .map((key) => `${key}: ${JSON.stringify(seen[key])}, expected ${JSON.stringify(want[key])}`)
    .concat(await machine.audit())
}
