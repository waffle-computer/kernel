import { createRuntime, type Runtime, type RuntimeOptions } from "../runtime.js"
import { createWafflifyTestRuntime } from "./helpers/wafflify-runtime.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/platform.js"
import { wafflifyPages } from "../interrupt/wafflify-prepare.js"
import { CONTROL_GRANT_BYTES } from "../memory/control.js"
import { WasmSection } from "../memory/wasm-format.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../memory/shared-memory-refusal.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { ProgramLoadKind, ProcessExitKind, Signal } from "../proc/types.js"
import { uleb, wasmName } from "./fixtures/n1-wasm-programs.js"
import { greetingWasm } from "./interrupt-admitted-fixture.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

const executable = {
  registered: "/bin/registered",
  raw: "/raw.wasm",
  spin: "/bin/spin",
  cold: "/bin/cold",
} as const
const stdout = {
  registered: "registered ran\n",
  raw: "leased file ran\n",
  spin: "ready\n",
  cold: "cold tool\n",
} as const
const decode = new TextDecoder()
export function smallGuest(text: string) {
  return greetingWasm(text, { fixedMemory: true })
}
/** The module with a custom section of `padding` zero bytes, which changes nothing it does. */
function padded(module: Uint8Array, padding: number): Uint8Array<ArrayBuffer> {
  const name = wasmName("padding")
  const id: number[] = [WasmSection.Custom]
  const header = id.concat(uleb(name.length + padding), name)
  const out = new Uint8Array(module.byteLength + header.length + padding)
  out.set(module)
  out.set(header, module.byteLength)
  return out
}
// The tool's charge grows with its input, and every Worker launch charges a control grant. At a
// half that grant the cold guest costs the tool more than a launch costs the page.
const coldGuest = padded(smallGuest(stdout.cold), CONTROL_GRANT_BYTES / 2)
/** What the tool is charged to prepare the cold guest. */
export const coldToolBytes = wafflifyPages(coldGuest) * PAGE_BYTES
// Include ordinary Worker control grants and outstanding cleanup, while
// keeping the entire page one Wasm page below the cold guest's tool reservation.
export const guestBudget = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(coldToolBytes - PAGE_BYTES),
  counts: { privateMemory: true, sharedMemory: true, fixedBuffer: true },
})
const launchOptions = { deadlineMs: SUBPROCESS_TEST_MS }

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason)
}

async function run(runtime: Runtime, path: string, expected: string) {
  const result = await runtime.run(path, [], launchOptions)
  const output = decode.decode(result.stdout.bytes)
  check(
    result.exit?.kind === ProcessExitKind.EXITED &&
      result.exit.code === 0 &&
      !result.stopRequested &&
      !result.stdout.truncated &&
      !result.stderr.truncated &&
      !result.stderr.bytes.length &&
      output === expected,
    JSON.stringify({ path, exit: result.exit, output, stderr: decode.decode(result.stderr.bytes) }),
  )
  return output
}

async function interrupt(runtime: Runtime) {
  const ready = Promise.withResolvers<void>()
  const command = runtime.spawn(executable.spin, [], {
    ...launchOptions,
    stdout: {
      onChunk() {
        ready.resolve()
      },
    },
  })
  await Promise.race([
    ready.promise,
    command.result.then((result) => {
      throw Error("spin exited before readiness: " + JSON.stringify(result.exit))
    }),
  ])
  await command.signal(Signal.SIGTERM)
  const result = await command.result
  check(
    result.exit?.kind === ProcessExitKind.SIGNALED &&
      result.exit.code === Signal.SIGTERM &&
      !result.stopRequested &&
      decode.decode(result.stdout.bytes) === stdout.spin &&
      !result.stdout.truncated &&
      !result.stderr.truncated &&
      result.stderr.bytes.length === 0,
    "wrong spin outcome: " + JSON.stringify(result),
  )
  return result.exit.status
}

export async function launchArm(
  rust: boolean,
  prime: boolean,
  workers?: RuntimeOptions["workers"],
) {
  const construct = rust ? createWafflifyTestRuntime : createRuntime
  const runtime = construct({
    workers,
    filesystem: { storage: "memory" },
    sharedMemory: prime ? undefined : guestBudget,
  })
  try {
    const registered = smallGuest(stdout.registered)
    const raw = smallGuest(stdout.raw)
    const spin = greetingWasm(stdout.spin, { fixedMemory: true, spin: true })
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "reload",
        programs: [
          { path: executable.registered, source: async () => registered },
          { path: executable.spin, source: async () => spin },
        ],
      }),
    ])
    await runtime.filesystem.writeFile(executable.raw, raw, { mode: 0o755 })
    const greeting = await run(runtime, executable.registered, stdout.registered)
    const file = await run(runtime, executable.raw, stdout.raw)
    const status = await interrupt(runtime)
    const memory = runtime.sharedMemory.snapshot()
    if (!prime)
      check(
        memory.budgetBytes !== null && memory.budgetBytes < coldToolBytes,
        "warm runtime allowed the tool",
      )
    check(
      !memory.holders.some(
        (holder) => holder.label === "guest-memory" && holder.declaredBytes === coldToolBytes,
      ),
      "tool reservation survived processing",
    )
    return { rust, greeting, file, status, budget: memory.budgetBytes }
  } finally {
    await runtime.dispose()
  }
}

export async function refusedColdTool(workers?: RuntimeOptions["workers"]) {
  const runtime = createWafflifyTestRuntime({
    workers,
    filesystem: { storage: "memory" },
    sharedMemory: guestBudget,
  })
  try {
    let error: unknown
    await installPrograms(
      runtime,
      [
        defineProgramPackage({
          name: "cold",
          programs: [{ path: executable.cold, source: async () => coldGuest }],
        }),
      ],
      {
        onLoad(_, state) {
          if (state.kind === ProgramLoadKind.ERROR) error = state.error
        },
      },
    )
    const result = await runtime.run(executable.cold, [], launchOptions)
    check(
      result.exit?.kind === ProcessExitKind.START_FAILED && !result.stdout.bytes.length,
      "cold tool unexpectedly launched: " + JSON.stringify(result.exit),
    )
    check(
      error instanceof SharedMemoryAdmissionError &&
        error.refusal.kind === SharedMemoryRefusalKind.BUDGET &&
        error.refusal.requested === coldToolBytes,
      "wrong refusal: " + String(error),
    )
    return error.refusal.requested
  } finally {
    await runtime.dispose()
  }
}
