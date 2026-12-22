/** The time from a line typed at a shell's prompt to the next prompt. */
import { DASH, ENV, run, type Runner, type Terminal } from "./driver.ts"

const PROMPT = "@> "
const LONGEST_MS = 10_000
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** `atPrompt` runs when the shell has printed its first prompt, and the first line is typed after it. */
export async function prompts(runner: Runner, line: string, count: number, restMs: number, atPrompt?: () => Promise<void>): Promise<number[]> {
  const text = new TextEncoder()
  const read = new TextDecoder()
  let out = ""
  let seen = (): void => {}
  /** Resolves when a prompt has been printed after `from` characters. */
  const prompt = (from: number): Promise<void> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no prompt after ${JSON.stringify(out.slice(from))}`)), LONGEST_MS)
    seen = () => {
      if (!out.endsWith(PROMPT) || out.length <= from) return
      clearTimeout(timer)
      seen = () => {}
      resolve()
    }
    seen()
  })
  const times: number[] = []
  const talk = async (terminal: Terminal): Promise<void> => {
    await prompt(0)
    await atPrompt?.()
    for (let i = 0; i < count; i++) {
      await sleep(restMs)
      const from = out.length
      const typed = performance.now()
      terminal.type(text.encode(`${line}\n`))
      await prompt(from)
      times.push(performance.now() - typed)
    }
    terminal.type(text.encode("exit\n"))
  }
  let talking: Promise<void> | undefined
  await run(runner, {
    argv: [DASH, "-i"], env: { ...ENV, PS1: PROMPT }, cwd: "/work",
    stdout: (bytes) => {
      out += read.decode(bytes, { stream: true })
      seen()
    },
    stderr: () => {},
    terminal: { rows: 24, columns: 80, onReady: (terminal) => void (talking = talk(terminal)) },
  })
  await talking
  return times
}

/** Shells that sit at their prompt until the page goes away. Resolves when all of them have printed it. */
export async function idleShells(runner: Runner, count: number): Promise<void> {
  const shell = (): Promise<void> => new Promise((ready, reject) => {
    let out = ""
    run(runner, {
      argv: [DASH, "-i"], env: { ...ENV, PS1: PROMPT }, cwd: "/work",
      stdout: (bytes) => {
        out += new TextDecoder().decode(bytes)
        if (out.endsWith(PROMPT)) ready()
      },
      stderr: () => {},
      terminal: { rows: 24, columns: 80, onReady: () => {} },
    }).then(() => reject(new Error("the shell ended")), reject)
  })
  for (let i = 0; i < count; i++) await shell()
}
