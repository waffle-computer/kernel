/** Makes a program's five calls several times over, for a measurement. `repeat.wat` says how. */
import type { Guest } from "../../abi/wire.ts"

export const AGAIN = ["open", "dup", "stat", "mask"] as const
export type Again = Partial<Record<(typeof AGAIN)[number], number>>
const SEEN = ["open", "dup", "stat", "mask", "close"] as const
export type Seen = Record<(typeof SEEN)[number], number>
/** Where a program finds each call. */
const PLACES = { open: ["runtime_fs", "path_open_mode"], dup: ["runtime_proc", "fd_dup"], close: ["wasi_snapshot_preview1", "fd_close"], stat: ["runtime_fs", "path_filestat_ext"], mask: ["runtime_proc", "signal_mask"] } as const

const counter = (): WebAssembly.Global<"i32"> => new WebAssembly.Global({ value: "i32", mutable: true }, 0)
const countersFor = <Name extends string>(names: readonly Name[]): Record<Name, WebAssembly.Global<"i32">> =>
  Object.fromEntries(names.map((name) => [name, counter()])) as Record<Name, WebAssembly.Global<"i32">>

/** One in each Worker. */
export class Repeater {
  private readonly module: WebAssembly.Module
  private readonly again = countersFor(AGAIN)
  private readonly seen = countersFor(SEEN)
  constructor(bytes: Uint8Array<ArrayBuffer>) {
    this.module = new WebAssembly.Module(bytes)
  }
  set(again: Again): void {
    for (const name of AGAIN) this.again[name].value = again[name] ?? 0
  }
  /** The program's own calls since the last time. */
  take(): Seen {
    const seen = Object.fromEntries(SEEN.map((name) => [name, this.seen[name].value])) as Seen
    for (const name of SEEN) this.seen[name].value = 0
    return seen
  }
  /** Put it between a program and `imports`. A program that does not import a call never makes it. */
  between(imports: WebAssembly.Imports, guest: Guest): void {
    const own = imports as Record<string, Record<string, WebAssembly.ImportValue> | undefined>
    const calls: Record<string, WebAssembly.ImportValue> = { peek: (at: number) => guest.view.getInt32(at, true) }
    const wanted = SEEN.filter((name) => own[PLACES[name][0]]?.[PLACES[name][1]])
    for (const name of SEEN) calls[name] = own[PLACES[name][0]]?.[PLACES[name][1]] ?? (() => 0)
    const { exports } = new WebAssembly.Instance(this.module, { calls, again: this.again, seen: this.seen })
    for (const name of wanted) own[PLACES[name][0]]![PLACES[name][1]] = exports[name] as WebAssembly.ImportValue
  }
}
