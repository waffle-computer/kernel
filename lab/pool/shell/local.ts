// The same system under Bun.
import { forkParts } from "../guest/fork.ts"
import { giveMemory } from "../guest/given-memory.ts"
import type { Program } from "../guest/worker-host.ts"
import { buildCompanion, programBytes } from "../harness/companions.ts"
import { FORKING, NAMES } from "../harness/names.ts"
import type { Setup } from "./worker.ts"

export const localPrograms = (given: boolean): Promise<Program[]> =>
  Promise.all(
    NAMES.map(async (name) => {
      const bytes = await programBytes(name)
      const changed = given ? giveMemory(bytes) : undefined
      const program = { name, module: await WebAssembly.compile(changed?.bytes ?? bytes), memory: changed?.limits }
      if (!(FORKING as readonly string[]).includes(name)) return program
      return { ...program, fork: forkParts(bytes, await WebAssembly.compile(await buildCompanion(name))) }
    }),
  )

export async function startLocal(setup: Setup, entry = new URL("./worker.ts", import.meta.url)): Promise<Worker> {
  const made = new Worker(entry.href)
  await new Promise((resolve, reject) => {
    made.onmessage = resolve
    made.onerror = (event) => reject(new Error(event.message))
    made.postMessage(setup)
  })
  return made
}
