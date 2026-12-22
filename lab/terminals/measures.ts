/** What a person would notice, timed in the page. The same code measures the prototype and main. */
import type { Place } from "./cases.ts"
import { ENV } from "./env.ts"
import { PROMPT } from "./talk.ts"

export interface KeyPlan {
  readonly argv: readonly string[]
  /** What the program shows once it can be typed at. */
  readonly ready: string
  readonly keys: number
  /** What a key shows, with `$` for the key and `#` for its code. */
  readonly shows: string
  /** A script that runs beside it, until the measurement kills it. */
  readonly load?: string
  readonly gapMs?: number
}
export interface KeyTimes {
  /** Milliseconds from the key until its echo is in the page, and until the next frame has it. */
  readonly echo: readonly number[]
  readonly drawn: readonly number[]
}
const KEYS = "abcdefghijklmnoprstuvwxyz"
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const frame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve))
/** The end of a frame: a message is delivered after the frame that `requestAnimationFrame` prepares. */
async function painted(): Promise<number> {
  await frame()
  const channel = new MessageChannel()
  await new Promise<void>((resolve) => {
    channel.port1.onmessage = () => resolve()
    channel.port2.postMessage(0)
  })
  channel.port1.close()
  return performance.now()
}

export async function keys(place: Place, { argv, ready, keys: count, shows, load, gapMs = 40 }: KeyPlan): Promise<KeyTimes> {
  const beside = load ? place.sh(load) : undefined
  if (load) await sleep(300)
  const { talk, close } = await place.open(argv)
  await talk.see(ready)
  const screen = document.body.appendChild(document.createElement("pre"))
  const [echo, drawn]: [number[], number[]] = [[], []]
  // The first few find everything cold.
  for (let i = -5; i < count; i++) {
    const key = KEYS[(i + 5) % KEYS.length]!
    // A person never types in step with the frames.
    await sleep(gapMs + Math.random() * 17)
    const wanted = shows.replace("$", key).replace("#", key.charCodeAt(0).toString(16))
    const typed = performance.now()
    talk.type(key)
    await talk.see(wanted)
    const there = performance.now()
    screen.textContent += wanted
    const seen = await painted()
    if (i < 0) continue
    echo.push(there - typed)
    drawn.push(seen - typed)
  }
  screen.remove()
  close()
  if (beside) await beside
  return { echo, drawn }
}
/** The browser's own part of `drawn`: a text that is there `lateMs` after the key without any program. */
export async function frames(count: number, lateMs: number): Promise<number[]> {
  const screen = document.body.appendChild(document.createElement("pre"))
  const drawn: number[] = []
  for (let i = 0; i < count; i++) {
    await sleep(40 + Math.random() * 17)
    const typed = performance.now()
    while (performance.now() - typed < lateMs);
    screen.textContent += "x"
    drawn.push((await painted()) - typed)
  }
  screen.remove()
  return drawn
}
/** Runs a program that prints its own numbers. */
export async function program(place: Place, script: string): Promise<string> {
  return place.sh(script)
}
/** From Enter to the next prompt, for a command that a person waits for. */
export async function commands(place: Place, argv: readonly string[], line: string, count: number): Promise<number[]> {
  const { talk, close } = await place.open(argv)
  await talk.see(PROMPT)
  const times: number[] = []
  for (let i = -3; i < count; i++) {
    await sleep(20)
    const typed = performance.now()
    talk.type(`${line}\n`)
    await talk.see("\n")
    await talk.see(PROMPT)
    if (i >= 0) times.push(performance.now() - typed)
  }
  close()
  return times
}

const holding: Awaited<ReturnType<Place["open"]>>[] = []
/** Opens so many connections, both ends in here, says `bytes` on each in both directions, and leaves them open. */
export async function hold(place: Place, count: number, bytes: number): Promise<string> {
  const program = await place.open(["/usr/bin/many", "hold", String(count), String(bytes)], ENV)
  holding.push(program)
  await program.talk.see(" connections: ", 60_000)
  return (await program.talk.see("\r\n")).trim()
}
export async function release(): Promise<void> {
  for (const { talk, ended } of holding.splice(0)) {
    talk.type("\x04")
    await ended
  }
}
