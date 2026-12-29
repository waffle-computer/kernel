/** Inspect the results of both builds before replacing the intervals used in the browser. */
import { writeFileSync } from "node:fs"
import { BESIDE_DISK } from "./beside-disk.ts"
import { Core } from "./builds.ts"
import { coreFile } from "./files.ts"
import { histories, type NoteInterval, RECORDED_STEPS } from "./recorded-steps.ts"
import { FILES } from "./together-files.ts"
import { SHARED } from "./together-shared.ts"
import { TERMINALS } from "./together-terminals.ts"
import { PROCESSES_AND_PIPES, type Subject, together } from "./together.ts"

const GROUPS = { TOGETHER: PROCESSES_AND_PIPES, FILES, SHARED, TERMINALS, DISK: BESIDE_DISK }
const WRITE = "--write"
const SHOW = "--show"

async function replay(name: string, subject: Subject, only?: number): Promise<string[]> {
  const rows = subject.recorded.map(() => "")
  const note: NoteInterval = (seed, first, before, digest, events) => {
    const index = seed - 1
    rows[index] += digest
    if (!only && digest === before) return
    console.log(
      `${name} seed ${seed}, steps ${first} to ${first + events.length - 1}, ${before} -> ${digest}`,
    )
    for (const [at, event] of events.entries()) console.log(first + at, event)
  }
  const builds = { core: Core.CHECKED, bytesOf: coreFile }
  const { bad } = await together(only ?? 1, only ? 1 : rows.length, RECORDED_STEPS, builds, false, {
    ...subject,
    note,
  })
  if (bad.length) throw new Error(`${name}\n${bad.join("\n")}`)
  if (only) return []
  histories(subject.recorded.length, rows)
  return [`export const ${name} = histories(${rows.length}, [`].concat(
    rows.map((row) => `  "${row}",`),
    "])",
  )
}

export async function replayHistories(args: readonly string[]): Promise<void> {
  const [mode, group, number] = args
  if (mode === SHOW) {
    const entry = Object.entries(GROUPS).find(([name]) => name === group?.toUpperCase())
    const seed = Number(number)
    if (
      args.length !== 3 ||
      !entry ||
      !Number.isSafeInteger(seed) ||
      seed < 1 ||
      seed > entry[1].recorded.length
    )
      throw new Error("expected --show GROUP SEED for a recorded seed")
    await replay(entry[0], entry[1], seed)
    return
  }
  if (args.length && (args.length !== 1 || mode !== WRITE))
    throw new Error("use histories, histories --write or histories --show GROUP SEED")
  const lines = [
    "/** Programs in seed order, starting at one. See recorded-steps.ts for the intervals. */",
    'import { histories } from "../recorded-steps.ts"',
  ]
  for (const [name, subject] of Object.entries(GROUPS)) {
    lines.push(...(await replay(name, subject)))
    console.log(name, subject.recorded.length, "seeds checked on both builds")
  }
  if (mode === WRITE)
    writeFileSync(new URL("./answers/together.ts", import.meta.url), lines.join("\n") + "\n")
}
