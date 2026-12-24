/** Reads a terminal's output as a product does, and remembers what it has seen. */
import type { Runtime } from "../../../../../runtime.ts"
import { type Place, sleep } from "../case.ts"

export type Terminal = ReturnType<Runtime["openTerminal"]>
export type Command = ReturnType<Runtime["spawn"]>
export const GLASS = "/usr/bin/glass"
const LETTERS = 26
const FIRST = 97
const encoder = new TextEncoder()

export class Looking {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly decoder = new TextDecoder()
  text = ""
  /** How much of the text `until` has gone past. */
  private from = 0
  constructor(readonly terminal: Terminal) {
    this.reader = terminal.output.getReader()
  }
  /** Until this comes after what was seen before. Answers what was in between. */
  async until(wanted: string): Promise<string> {
    let at = this.text.indexOf(wanted, this.from)
    while (at < 0) {
      const { done, value } = await this.reader.read()
      if (done) throw new Error(`the output ends with ${JSON.stringify(this.text.slice(-200))}`)
      const next = Math.max(this.from, this.text.length - wanted.length)
      this.text += this.decoder.decode(value, { stream: true })
      at = this.text.indexOf(wanted, next)
    }
    const before = this.text.slice(this.from, at)
    this.from = at + wanted.length
    return before
  }
  /** So many letters in their order, or which one is wrong. */
  async letters(count: number, between: () => Promise<unknown> = async () => {}): Promise<string> {
    for (let at = 0; at < count;) {
      const { done, value } = await this.reader.read()
      if (done) return `it ends after ${at}`
      const wrong = value.findIndex((byte, i) => byte !== FIRST + ((at + i) % LETTERS))
      if (wrong >= 0) return `letter ${at + wrong} is ${value[wrong]}`
      at += value.length
      if (at > count) return `${at - count} too many`
      await between()
    }
    return "whole"
  }
  /** Until it ends. */
  async end(): Promise<"ended"> {
    while (!(await this.reader.read()).done);
    return "ended"
  }
}
/** A terminal with somebody who looks at it, and a program on it. */
export function begin(
  { runtime }: Place,
  args: readonly string[],
  size = { cols: 80, rows: 24 },
): { terminal: Terminal; screen: Looking; command: Command } {
  const terminal = runtime.openTerminal(size)
  return {
    terminal,
    screen: new Looking(terminal),
    command: runtime.spawn(GLASS, args, { terminal }),
  }
}
export const type = (terminal: Terminal, text: string): number =>
  terminal.write(encoder.encode(text))
export const lettersOf = (count: number): Uint8Array =>
  Uint8Array.from({ length: count }, (_, at) => FIRST + (at % LETTERS))
/** All of it, however little room there is. */
export async function typeAll(terminal: Terminal, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.length;) {
    at += terminal.write(bytes.subarray(at))
    if (at < bytes.length) await terminal.writable()
  }
}
export const exitOf = async ({ result }: Command): Promise<unknown> => (await result).exit
/** How a command ends, in a word or two. One that doesn't is killed. */
export async function endOf(command: Command, within = 2000): Promise<string> {
  const end = command.result.then(
    ({ exit }) => (exit?.kind === "signaled" ? `signaled ${exit.code}` : `${exit?.kind}`),
    (error: Error) => error.message,
  )
  const known = await Promise.race([end, sleep(within).then(() => "goes on")])
  await command.kill().catch(() => {})
  return known
}
/** Of a command whose terminal is closed while it starts: before that, and after it. */
export const ENDS_OF_A_START = ["Terminal is closed", "signaled 1"]
export const messageOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "nothing",
    (error: Error) => error.message,
  )
