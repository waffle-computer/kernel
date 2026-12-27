/**
 * Another process of the computer that changes the folder without a pause: it moves directories away and back, and puts links, FIFOs
 * and other directories in their places. It is a function whose text is started, so it can use nothing from around it.
 */
import { type ChildProcess, spawn } from "node:child_process"
import type * as Fs from "node:fs"

/** `scratch` is that of a `Tree`. It says how many changes it has made whenever it is asked. */
function swap(scratch: string, seed: number): void {
  const fs = process.getBuiltinModule("node:fs") as typeof Fs
  const top = `${scratch}/top`
  const outside = `${scratch}/outside`
  const PLACES = ["a", "a/b", "a/b/c", "a/file", "a/b/file", "a/b/c/file"]
  const TEXTS = [
    outside,
    `${outside}/a`,
    "../outside",
    "../../outside",
    "../../../outside/a",
    "..",
    "../..",
    ".",
    "/",
    "b",
    "file",
  ]
  const HELD = 0.3
  let state = seed
  const random = (): number => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x1_0000_0000
  }
  const one = <T>(some: readonly T[]): T => some[Math.floor(random() * some.length)]!
  let made = 0
  /** Others only add names of their own, so a step that fails is a mistake in here. */
  const move = (from: string, to: string): void => {
    fs.renameSync(from, to)
    made++
  }
  /** Somebody may put something into the directory while it is emptied, or make another one. */
  const clear = (place: string): void => {
    while (fs.lstatSync(place, { throwIfNoEntry: false })) {
      try {
        fs.rmSync(place, { recursive: true, force: true })
      } catch (error) {
        if ((error as { readonly code?: string }).code !== "ENOTEMPTY") throw error
      }
    }
  }
  /** Something else is in this place for a moment. */
  const replace = (): void => {
    const place = `${top}/${one(PLACES)}`
    const aside = random() < HELD ? `${scratch}/aside` : `${top}/aside`
    move(place, aside)
    if (random() < HELD) fs.mkdirSync(place)
    else fs.symlinkSync(one(TEXTS), place)
    if (random() < HELD) for (let i = 0; i < 1000; i++) random()
    // A directory has to go first. A link may be replaced at once, unless a directory comes.
    clear(place)
    move(aside, place)
  }
  /** A directory is somewhere else for a moment, in the folder or beside it. */
  const carry = (): void => {
    const place = `${top}/${one(["a", "a/b", "a/b/c"])}`
    const other = one([
      `${scratch}/moved`,
      `${outside}/a/moved`,
      `${top}/moved`,
      `${scratch}/crate/nest/moved`,
    ])
    move(place, other)
    if (other.includes("crate") && random() < 0.5) bring()
    move(other, place)
  }
  /** What is around `nest` comes into the folder, and `nest` never does. */
  const bring = (): void => {
    move(`${scratch}/crate/nest`, `${scratch}/nest`)
    move(`${scratch}/crate`, `${top}/crate`)
    move(`${top}/crate`, `${scratch}/crate`)
    move(`${scratch}/nest`, `${scratch}/crate/nest`)
  }
  const work = [replace, replace, replace, carry, carry]
  const turn = (): void => {
    for (let i = 0; i < 100; i++) one(work)()
    setImmediate(turn)
  }
  process.stdin.on("data", () => process.stdout.write(`${made}\n`))
  process.stdin.on("end", () => process.exit(0))
  process.stdout.write("ready\n")
  turn()
}

export class Swapper {
  private readonly child: ChildProcess
  private readonly lines: string[] = []
  private hear: (() => void) | undefined
  private errors = ""
  constructor(scratch: string, seed: number) {
    const text = `(${swap.toString()})(${JSON.stringify(scratch)}, ${seed})`
    this.child = spawn(process.execPath, ["-e", text], { stdio: ["pipe", "pipe", "pipe"] })
    this.child.stdout!.setEncoding("utf8").on("data", (text: string) => {
      this.lines.push(...text.trim().split("\n"))
      this.hear?.()
    })
    this.child.stderr!.setEncoding("utf8").on("data", (text: string) => (this.errors += text))
    this.child.on("exit", () => this.hear?.())
  }
  /** What it says next. Throws when it has ended. */
  async said(): Promise<string> {
    while (this.lines.length === 0) {
      if (this.child.exitCode !== null) throw new Error(`the swapper has ended: ${this.errors}`)
      await new Promise<void>((resolve) => (this.hear = resolve))
    }
    return this.lines.shift()!
  }
  /** How many changes it has made until now. */
  made(): Promise<number> {
    this.child.stdin!.write("?")
    return this.said().then(Number)
  }
  async end(): Promise<void> {
    if (this.child.exitCode !== null) return
    const gone = new Promise((resolve) => this.child.once("exit", resolve))
    this.child.stdin!.end()
    await gone
  }
}
