/** Files and names that come late: what a page brings, when, and what programs see of it. Run by `check.ts` and in browsers. */
import type { Result } from "../combined/driver.ts"
import { Errno } from "../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { CannotBring, type Supplier } from "./pending.ts"
import { hexOf, sourceOf } from "./source.ts"
import type { MountOptions } from "../../packages/waffle/kernel/core-ts/late/volumes.ts"

const encoder = new TextEncoder()
export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** How long a download takes when the test wants something to happen meanwhile. */
const SLOW_MS = 400
/** When the test wants it to be stopped: longer than a busy computer takes until then. */
const STOPPED_MS = 10_000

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
  /** How long the first one takes, when that is not the same. */
  firstMs: number | undefined
  machine!: Machine
  /** The number that the next file gets. */
  nextId = 1

  clear(): void {
    this.bytes.clear()
    this.names.clear()
    this.asked = []
    this.aborted = []
    this.delayMs = 10
    this.firstMs = undefined
    this.nextId = 1
  }
  async contents(source: Int32Array, signal: AbortSignal): Promise<Uint8Array> {
    const id = this.ids.get(hexOf(source)) ?? 0
    await this.deliver(String(id), signal)
    const found = this.bytes.get(id)
    if (found instanceof Uint8Array) return found
    throw found === undefined ? new Error("nobody has it") : new CannotBring(found)
  }
  async name(path: string, signal: AbortSignal): Promise<void> {
    await this.deliver(path, signal)
    const found = this.names.get(path)
    if (typeof found === "number") throw new CannotBring(found)
    if (found !== undefined) await this.machine.put(path, encoder.encode(found))
  }
  private async deliver(what: string, signal: AbortSignal): Promise<void> {
    this.asked.push(what)
    signal.addEventListener("abort", () => this.aborted.push(what))
    await pause((this.asked.length === 1 ? this.firstMs : undefined) ?? this.delayMs)
  }
  /** A file of `text` that comes when it is wanted, or fails with an errno. */
  async file(path: string, text: string | Uint8Array, mode = 0o644, fails?: number): Promise<number> {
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
export type Case = readonly [name: string, prepare: (shelf: Shelf) => unknown, script: string, expected: Expected, meanwhile?: (shelf: Shelf) => Promise<void>]

const LOOK_MS = 20
const LONG = "0123456789abcde\n".repeat(200_000)
const HELLO = "hello\n"
/** A program that only ends, `(memory (export "memory") 1) (func (export "_start"))`, and no copy of one that the page has. */
const STRANGER = Uint8Array.from(
  atob("AGFzbQEAAAABBAFgAAADAgEABQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAAKBAECAAs="),
  (letter) => letter.charCodeAt(0),
)
const file = (shelf: Shelf): Promise<number> => shelf.file("/work/a", HELLO)
const slowly = async (shelf: Shelf): Promise<void> => {
  shelf.delayMs = SLOW_MS
  await file(shelf)
}
const stopped = async (shelf: Shelf): Promise<void> => {
  shelf.firstMs = STOPPED_MS
  await slowly(shelf)
}
const lookSoon = async (shelf: Shelf): Promise<void> => {
  await pause(SLOW_MS / 2)
  shelf.machine.look()
}
/** Also when it takes long until nobody waits for it. */
const lookUntilStopped = async (shelf: Shelf): Promise<void> => {
  for (let waited = 0; shelf.aborted.length === 0 && waited < STOPPED_MS; waited += LOOK_MS) {
    await pause(LOOK_MS)
    shelf.machine.look()
  }
}
/**
 * The shell says "Killed" or "Terminated" only when `wait` itself hears of the end first. With a quick end the command before
 * it does, on Linux too. So the cases do not look at that word.
 */
export const CASES: readonly Case[] = [
  ["open brings it", file, "cat a; cat a", { out: "hello\nhello\n", asked: ["1"] }],
  ["names, sizes and modes are there before", (s) => s.file("/work/a", HELLO, 0o640), "late stat a -- path a -- access a; [ -s a ] && echo yes", { out: "6 100640 1\nyes\n", asked: [] }],
  ["names change while it is pending", file, "late link a b -- mv a c -- same b c -- stat c; rm b c", { out: "one system same\n6 100644 2\n", asked: [] }],
  ["two want the same", file, "cat a & cat a & wait", { out: "hello\nhello\n", asked: ["1"] }],
  ["two names of one file", file, "late link a b; cat a & cat b & wait; rm b", { out: "hello\nhello\n", asked: ["1"] }],
  ["a long one", (s) => s.file("/work/a", LONG), "sha256sum <a; wc -c <a", { out: "a6ccd06be6ea2da5a402eef6978e465bd1ee94201a4a3bc397d0457881e1d4b2  -\n3200000\n", asked: ["1"] }],
  ["it cannot be brought", (s) => s.file("/work/a", HELLO, 0o644, Errno.IO), "cat a; echo $?; cat a; ls a", { out: "1\na\n", err: "cat: a: I/O error\ncat: a: I/O error\n", asked: ["1", "1"] }],
  ["the page says why", (s) => s.file("/work/a", HELLO, 0o644, Errno.NOSPC), "cat a; echo $?", { out: "1\n", err: "cat: a: No space left on device\n", asked: ["1"] }],
  ["it has another size than was said", async (s) => s.bytes.set(await file(s), encoder.encode("hell")), "cat a; echo $?", { out: "1\n", err: "cat: a: I/O error\n", asked: ["1"] }],
  ["emptied instead of read", file, "echo new >a; cat a", { out: "new\n", asked: [] }],
  ["cut to nothing", file, "late truncate a 0; cat a; late truncate a 2 -- stat a", { out: "2 100644 1\n", asked: [] }],
  ["cut in the middle", file, "late truncate a 4; cat a", { out: "hell", asked: ["1"] }],
  ["added to", file, "echo new >>a; cat a", { out: "hello\nnew\n", asked: ["1"] }],
  ["it is there, so O_EXCL fails", file, "set -C; echo new >a; echo $?", { out: "2\n", err: "/usr/bin/dash: 1: cannot create a: File exists\n", asked: [] }],
  ["removed on the way", slowly, "cat a & late nap 100 -- rm a; wait $!; echo $?", { out: "1\n", err: "cat: a: No such file or directory\n", asked: ["1"] }],
  ["replaced on the way", slowly, "cat a & echo new >b; late nap 100 -- mv b a; wait $!; cat a", { out: "new\nnew\n", asked: ["1"] }],
  ["written on the way", slowly, "cat a & late nap 100; echo new >a; wait $!; cat a", { out: "new\nnew\n", asked: ["1"] }],
  ["the program ends", stopped, "cat a & p=$!; late nap 100; kill $p; wait $p 2>/dev/null; echo $?", { out: "143\n", asked: ["1"], aborted: ["1"] }, lookUntilStopped],
  ["it ends and another one comes", stopped, "cat a & p=$!; late nap 100; kill $p; late nap 200; cat a", { out: HELLO, asked: ["1", "1"], aborted: ["1"] }, lookUntilStopped],
  ["one of two ends", slowly, "cat a & p=$!; cat a & late nap 100; kill $p; wait", { out: HELLO, asked: ["1"], aborted: [] }, lookSoon],
  ["a handler runs, and open goes on", slowly, "late ring a 100 again", { out: "1 hello\n", asked: ["1"] }],
  ["a handler ends open", stopped, "late ring a 100; late nap 400", { out: "1 Interrupted system call\n", asked: ["1"], aborted: ["1"] }, lookUntilStopped],
  ["a program", async (s) => s.file("/work/a", await s.machine.program("echo"), 0o755), "./a hi; ./a you", { out: "hi\nyou\n", asked: ["1"] }],
  ["a program that the page has already", async (s) => {
    const bytes = await s.machine.program("echo")
    await s.machine.pend("/work/a", await sourceOf(bytes), bytes.length, 0o755)
  }, "./a hi; cp a b; ./b you; echo more >>a; late same a b -- same a a", { out: "hi\nyou\none system other\none system same\n", asked: [] }],
  ["contents that nobody knows", async (s) => s.machine.pend("/work/a", await sourceOf(encoder.encode("lost")), 9, 0o755), "cat a; ./a; echo $?; echo more >>a; late stat a; echo new >a; cat a", {
    out: "126\n9 100755 1\nnew\n", err: "cat: a: I/O error\n/usr/bin/dash: 1: ./a: I/O error\n/usr/bin/dash: 1: cannot create a: I/O error\n", asked: ["0", "0", "0"],
  }],
  ["a script and what runs it", async (s) => {
    await s.file("/work/a", "#!/work/b\necho script $1\n", 0o755)
    await s.file("/work/b", await s.machine.program("dash"), 0o755)
  }, "./a one", { out: "script one\n", asked: ["1", "2"] }],
  ["a program that cannot be brought", (s) => s.file("/work/a", HELLO, 0o755, Errno.IO), "./a; echo $?", { out: "126\n", err: "/usr/bin/dash: 1: ./a: I/O error\n", asked: ["1"] }],
  ["a file for a child of posix_spawn", (s) => s.file("/work/in", HELLO), "late spawn /usr/bin/cat once in; ls", { out: "hello\nended 0\nin\nonce\n", asked: ["1"] }],
  ["posix_spawn of a program from a file", async (s) => {
    await s.file("/work/a", await s.machine.program("cat"), 0o755)
    await s.file("/work/in", HELLO)
  }, "late spawn ./a once in; ls", { out: "hello\nended 0\na\nin\nonce\n", asked: ["1", "2"] }],
  ["posix_spawn of a program that nobody knows", async (s) => {
    await s.file("/work/a", STRANGER, 0o755)
    await s.file("/work/in", HELLO)
  }, "late spawn ./a once in; ls", { out: "ended 0\na\nin\nonce\n", asked: ["1", "2"] }],
  ["posix_spawn gets no file", async (s) => s.file("/work/in", HELLO, 0o644, Errno.IO), "late spawn /usr/bin/cat once in; echo $?", { out: "I/O error\n1\n", asked: ["1"] }],
  ["the parent ends in posix_spawn", async (s) => {
    s.firstMs = STOPPED_MS
    await s.file("/work/in", HELLO)
  }, "late spawn /usr/bin/cat once in & p=$!; late nap 100; kill $p; wait $p 2>/dev/null; echo $?", { out: "143\n", asked: ["1"], aborted: ["1"] }, lookUntilStopped],
  ["names that come", (s) => s.names.set("/later/a", HELLO), "cat /later/a; cat /later/a; cat /later/b; [ -e /later/c ] || echo none; cat /later/b/d", {
    out: "hello\nhello\nnone\n", err: "cat: /later/b: No such file or directory\ncat: /later/b/d: No such file or directory\n", asked: ["/later/a", "/later/b", "/later/c", "/later/b"],
  }],
  ["a new file among them", (s) => s.names.set("/later/a", HELLO), "echo new >/later/n; cat /later/n; echo more >>/later/a; cat /later/a", { out: "new\nhello\nmore\n", asked: ["/later/n", "/later/a"] }],
  ["a name that cannot be brought", (s) => s.names.set("/later/a", Errno.IO), "cat /later/a; echo $?", { out: "1\n", err: "cat: /later/a: I/O error\n", asked: ["/later/a"] }],
  ["a program by its name", (s) => s.names.set("/later/run", "#!/bin/sh\necho ran $1\n"), "PATH=/usr/bin:/later; late chmod /later/run 755; run one", { out: "ran one\n", asked: ["/later/run"] }],
]

/** What is wrong with one case, or nothing. */
export async function runCase(machine: Machine, shelf: Shelf, [, prepare, script, expected, meanwhile]: Case): Promise<string[]> {
  await machine.sh("rm -rf /work/* /later/[a-z]*")
  shelf.clear()
  await prepare(shelf)
  const running = machine.sh(script)
  await meanwhile?.(shelf)
  const got = await running
  while (machine.running() > 0) await pause(5)
  const seen = { out: got.out, err: got.err, status: got.status, asked: shelf.asked, aborted: shelf.aborted }
  const want = { err: "", status: got.status, asked: shelf.asked, aborted: [], ...expected }
  const wrong = (Object.keys(seen) as (keyof typeof seen)[]).filter((key) => JSON.stringify(seen[key]) !== JSON.stringify(want[key]))
  return wrong.map((key) => `${key}: ${JSON.stringify(seen[key])}, expected ${JSON.stringify(want[key])}`).concat(await machine.audit())
}
