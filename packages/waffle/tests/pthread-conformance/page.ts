import { ChargeState } from "../../memory/shared-guest.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { createThreadRuntime } from "../threads-runtime-host.js"
import { deadline } from "../threads-runtime-regression-controls.js"

type Input = { program: string; modes: string[] }
type Sources = Map<string, Uint8Array<ArrayBuffer>>

const executable = (program: string) => "/bin/" + program
/** A hang cap for one mode; the thread-slot modes start hundreds of thread images. */
const MODE_DEADLINE_MS = 120_000
/** Both its modes end in a deadlock when libc runs a handler under a lock the handler needs. */
export const signalLocks = "signal-locks"
const SIGNAL_LOCKS_DEADLINE_MS = 30_000
/**
 * In this mode the page computes in blocks, with a gap after each. Without gaps Firefox gives the
 * page one message per block, and the program's thousand pipes need about four each.
 */
export const busyPage = "busy-page"
const BUSY_BLOCK_MS = 50
const BUSY_GAP_MS = 10

/** Keep the page busy until the returned function is called. */
function occupyPage(): () => void {
  let timer = setTimeout(block, 0)
  function block() {
    const end = performance.now() + BUSY_BLOCK_MS
    while (performance.now() < end);
    timer = setTimeout(block, BUSY_GAP_MS)
  }
  return () => clearTimeout(timer)
}

async function load(program: string) {
  const response = await fetch("/" + program + ".wasm")
  if (!response.ok) throw new Error(`${program} fetch failed: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function runModes(runtime: ReturnType<typeof createThreadRuntime>, inputs: Input[]) {
  const reports = []
  for (const { program, modes } of inputs) {
    const deadlineMs = program === signalLocks ? SIGNAL_LOCKS_DEADLINE_MS : MODE_DEADLINE_MS
    for (const mode of modes) {
      const command = runtime.spawn(executable(program), [mode], { deadlineMs })
      const release = mode === busyPage ? occupyPage() : undefined
      const result = await command.result.finally(release)
      reports.push({
        program,
        mode,
        exit: result.exit,
        truncated: result.stdout.truncated,
        stopped: result.stopRequested,
        stdout: Array.from(result.stdout.bytes),
        stderr: new TextDecoder().decode(result.stderr.bytes),
      })
    }
  }
  return reports
}

export async function execute(inputs: Input[], local?: Sources) {
  const errors: string[] = []
  const runtime = createThreadRuntime(local !== undefined, errors)
  try {
    const programs = inputs.map(({ program }) => ({
      path: executable(program),
      source: async () => local?.get(program) ?? load(program),
    }))
    await installPrograms(runtime, [
      defineProgramPackage({ name: "pthread-conformance", programs }),
    ])
    return { reports: await runModes(runtime, inputs), errors }
  } finally {
    await deadline(runtime.dispose(), "pthread disposal hung")
    if (
      runtime.sharedMemory.snapshot().sharedGuests.some(({ phase }) => phase === ChargeState.Debt)
    )
      errors.push("pthread disposal left shared guest debt")
  }
}
