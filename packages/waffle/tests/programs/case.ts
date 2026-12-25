/** What a case for programs looks like. See `../kernel/README.md`. */
export const Shell = { Dash: "dash", Bash: "bash" } as const
export type Shell = (typeof Shell)[keyof typeof Shell]

interface Known {
  readonly name: string
  /**
   * Why one of the kernels fails it, or why it can't run on Linux. The case still runs there, and the run fails once it
   * passes, so that the note goes. `typescript` is for the new kernel as long as its calls run in TypeScript: a fault that is
   * repaired in Rust alone.
   */
  readonly fails?: {
    readonly today?: string
    readonly new?: string
    readonly typescript?: string
    readonly linux?: string
  }
  /**
   * Why the new kernel runs it only with its core in Rust. For a race that the core in TypeScript loses now and then: a
   * reason in `fails` would be wrong whenever it wins.
   */
  readonly onlyInRust?: string
  /**
   * It needs threads, which the new kernel has only in a page. Nobody has to say so when a C program of its folder
   * includes the headers for them.
   */
  readonly threads?: boolean
  /** It fills a GiB of memory. Of such cases a run has only one at a time, in all engines together. */
  readonly isLarge?: boolean
  /** It needs Python's modules. */
  readonly python?: boolean
  readonly env?: Readonly<Record<string, string>>
}

/** Runs in an empty `/work`, as the user, with `/tmp` empty too. C programs of the same folder are commands. */
export interface ScriptCase extends Known {
  readonly script: string
  /** What it prints on Linux. */
  readonly out: string
  /** Its exit status. A signal counts as 128 and its number, as in a shell. */
  readonly status?: number
  /** It runs once in each of these. `dash` when nothing is said. */
  readonly shells?: readonly Shell[]
  /** Text files in `/work`, or elsewhere with a whole path. One that begins with `#!` can be run. */
  readonly files?: Readonly<Record<string, string>>
  readonly input?: string
  /** How long it may take on a busy machine. */
  readonly limitMs?: number
}

/** Opens a program on a terminal and does what a person would do. It fails when `talk` throws. */
export interface TerminalCase extends Known {
  /** `dash -i` when nothing is said. */
  readonly argv?: readonly string[]
  talk(terminal: Terminal): Promise<void>
}

export type Case = ScriptCase | TerminalCase

export const PROMPT = "@> "
export const DASH = ["/usr/bin/dash", "-i"]
export const BASH = ["/usr/bin/bash", "--norc", "--noprofile", "-i"]

export interface Terminal {
  type(text: string): Promise<void>
  /** Waits until this is on the screen, and answers what came before it. It fails when it takes too long. */
  see(wanted: string, limitMs?: number): Promise<string>
  /** Types a line at a shell, and answers what the command printed before the next prompt. */
  command(line: string): Promise<string>
  resize(rows: number, columns: number): Promise<void>
  /** Hangs up. */
  close(): Promise<void>
  /** How the program ended. */
  ended(limitMs?: number): Promise<number>
}

/** The lines of an output. */
export const lines = (...all: readonly (string | number)[]): string =>
  all.map((line) => `${line}\n`).join("")
