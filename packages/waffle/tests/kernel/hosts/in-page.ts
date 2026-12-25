/** The two ends between a page with a kernel and the runner outside: `expose` in the page, `PageMachine` for the runner. */
import type { Terminal } from "../../programs/case.ts"
import type { Machine, Ran, Run, TextFiles } from "./machine.ts"

type Method = keyof Machine
type TerminalMethod = keyof Terminal
/** The name in the page. */
const GLOBAL = "waffleTests"
/** The path at which the runner tells a page what the threads of its browser do. */
export const THREADS = "/threads"

export function expose(machine: Machine): void {
  const terminals: Terminal[] = []
  const answer = async (
    method: Method | TerminalMethod,
    args: unknown[],
    at?: number,
  ): Promise<unknown> => {
    if (at !== undefined) return callOf(terminals[at]!, method)(...args)
    const result = await callOf(machine, method)(...args)
    return method === "open" ? terminals.push(result as Terminal) - 1 : result
  }
  Object.assign(globalThis, { [GLOBAL]: answer })
}
type Call = (...args: unknown[]) => unknown
const callOf = (target: Machine | Terminal, method: string): Call =>
  (target as unknown as Record<string, Call>)[method]!.bind(target)

export type Evaluate = <T>(
  work: (argument: never) => T | Promise<T>,
  argument: unknown,
) => Promise<T>
type Request = readonly [method: string, args: readonly unknown[], at?: number]

export class PageMachine implements Machine {
  constructor(private readonly evaluate: Evaluate) {}
  private ask<T>(...request: Request): Promise<T> {
    const work = ([name, method, args, at]: [string, ...Request]) =>
      (globalThis as unknown as Record<string, Call>)[name]!(method, args, at) as T
    return this.evaluate(work as (argument: never) => T, [GLOBAL, ...request])
  }
  boot = (): Promise<void> => this.ask("boot", [])
  addPython = (): Promise<void> => this.ask("addPython", [])
  begin = (files: TextFiles): Promise<void> => this.ask("begin", [files])
  run = (run: Run): Promise<Ran> => this.ask("run", [run])
  left = (): Promise<string[]> => this.ask("left", [])
  audit = (): Promise<string[]> => this.ask("audit", [])
  describe = (): Promise<string> => this.ask("describe", [])
  dispose = (): Promise<void> => this.ask("dispose", [])
  async open(
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
    limitMs?: number,
  ): Promise<Terminal> {
    const at = await this.ask<number>("open", [argv, env, limitMs])
    const on = <T>(method: TerminalMethod, ...args: unknown[]): Promise<T> =>
      // What is left out would arrive as null in Safari, and as a limit that is over at once.
      this.ask(
        method,
        args.filter((each) => each !== undefined),
        at,
      )
    return {
      type: (text) => on("type", text),
      see: (wanted, limitMs) => on("see", wanted, limitMs),
      command: (line) => on("command", line),
      resize: (rows, columns) => on("resize", rows, columns),
      close: () => on("close"),
      ended: (limitMs) => on("ended", limitMs),
    }
  }
}
