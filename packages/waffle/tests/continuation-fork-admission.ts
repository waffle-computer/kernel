import { installContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import { ErrnoName } from "../core/control/errno-name.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { CommandPrograms, ProcessExitKind, ProgramLoadKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { preview1Launch, programLauncher } from "../programs/preview1.js"
import type { ProgramLoadState, Runtime } from "../runtime.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  type ContinuationHost,
  withContinuation,
} from "./continuation-fork-cases.js"
import { addStartSection } from "./fixtures/wasm-start-section.js"

const options = { deadlineMs: CONTINUATION_DEADLINE_MS }

export async function requireFormatError(
  runtime: Runtime,
  path: string,
  label: string,
  states: readonly ProgramLoadState["kind"][],
) {
  let reserved = false
  const uninstall = await installContinuationHooks(runtime, {
    begin: () => {
      reserved = true
    },
  })
  const result = await runtime.run(path, ["pipe-compute"], options).finally(uninstall)
  if (
    reserved ||
    states.includes(ProgramLoadKind.LOADED) ||
    !states.includes(ProgramLoadKind.ERROR) ||
    result.exit?.kind !== ProcessExitKind.START_FAILED ||
    result.exit.error !== ErrnoName.ENOEXEC ||
    result.stopRequested ||
    result.stdout.bytes.length ||
    result.stderr.bytes.length
  )
    throw new Error(
      `${label}: expected ENOEXEC at load, got ${JSON.stringify({ states, reserved, result })}`,
    )
}

async function rejectPrepared(label: string, host: ContinuationHost) {
  const states: ProgramLoadState["kind"][] = []
  await withContinuation(
    host,
    (runtime) => requireFormatError(runtime, CONTINUATION_PATH, label, states),
    {
      onLoad: (_, state) => states.push(state.kind),
    },
  )
}

async function receipt(host: ContinuationHost) {
  // Warm the module cache before either mismatch.
  const result = await withContinuation(host, (runtime) =>
    runtime.run(CONTINUATION_PATH, ["pipe-compute"], options),
  )
  await rejectPrepared("changed bytes", { ...host, source: host.fixtures["arena-refused"]!.bytes })
  await rejectPrepared("changed revision", {
    ...host,
    prepared: { ...host.prepared, revision: host.prepared.revision + 1 },
  })
  assertContinuationSuccess("pipe-compute", result)
}

async function installRaw(runtime: Runtime, host: ContinuationHost, names: readonly string[]) {
  const states: ProgramLoadState["kind"][] = []
  const programs = names.map((name) => ({
    path: `/bin/${name}`,
    source: async () => host.raw[name]!,
  }))
  await installPrograms(runtime, [defineProgramPackage({ name: "fork-probes", programs })], {
    onLoad: (_, state) => states.push(state.kind),
  })
  return states
}

function invalidRaw(name: string): ContinuationCase {
  return {
    name: `invalid-shape/${name}`,
    run: (host) =>
      withContinuation(host, async (runtime) => {
        const states = await installRaw(runtime, host, [name])
        await requireFormatError(runtime, `/bin/${name}`, name, states)
      }),
  }
}

// Rebind the output digest so the loader reaches the structural check.
function invalidPrepared(
  label: string,
  change: (host: ContinuationHost) => Uint8Array<ArrayBuffer>,
): ContinuationCase {
  return {
    name: `invalid-shape/${label}`,
    async run(host) {
      const source = change(host)
      if (!WebAssembly.validate(source)) throw new Error(`Invalid Wasm in ${label} control`)
      const output = { bytes: source.byteLength, sha256: await sha256Hex(source) }
      await rejectPrepared(label, { ...host, source, prepared: { ...host.prepared, output } })
    },
  }
}

async function runProbe(runtime: Runtime, name: string) {
  const result = await runtime.run(`/bin/${name}`, [], options)
  if (
    result.exit?.kind !== ProcessExitKind.EXITED ||
    result.exit.code !== 0 ||
    result.stopRequested
  )
    throw new Error(
      `${name}: expected both fork stubs to return ENOSYS, got ${JSON.stringify(result)}`,
    )
}

const Launch = {
  PRECOMPILED: "precompiled",
  CUSTOM: "custom",
  GRAPHICS: "graphics",
  NON_INTERRUPTIBLE: "non-interruptible",
} as const
type Launch = (typeof Launch)[keyof typeof Launch]

async function registerRefusal(runtime: Runtime, host: ContinuationHost, adapter: Launch) {
  const path = `/bin/${adapter}`
  await runtime.filesystem.writeFile(path, host.source, { mode: 0o755 })
  if (adapter === Launch.PRECOMPILED) {
    // A module-only registration cannot carry a receipt, even for the same prepared guest.
    runtime.registerAdapter(adapter, programLauncher(runtime))
    runtime.registerProgram(path, {
      adapter,
      module: new WebAssembly.Module(host.source),
      cooperative: true,
    })
    return path
  }
  runtime.registerAdapter(adapter, async (context, service) => {
    const display = adapter === Launch.GRAPHICS ? await runtime.display() : undefined
    return service.launchWorker(context, {
      [preview1Launch]: adapter === Launch.CUSTOM ? undefined : true,
      worker: host.workers.preview1,
      graphics: display?.grant({ gpu: false, surfaces: [] }),
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: adapter !== Launch.NON_INTERRUPTIBLE && context.interruptible,
      },
    })
  })
  runtime.registerProgram(path, { adapter, source: host.source, prepared: host.prepared })
  return path
}

async function unqualified(host: ContinuationHost) {
  await withContinuation(host, async (runtime) => {
    const probes = ["raw", "lookalike", "threaded"]
    await installRaw(runtime, host, probes.concat("baseline"))
    const start = runtime.identities.pid()
    await runProbe(runtime, "baseline")
    let previous = runtime.identities.pid()
    const perCommand = previous - start
    function checkPids(name: string) {
      const next = runtime.identities.pid()
      if (next - previous !== perCommand) throw new Error(`${name} reserved a PID`)
      previous = next
    }
    for (const name of probes) {
      await runProbe(runtime, name)
      checkPids(name)
    }
    for (const adapter of Object.values(Launch)) {
      const path = await registerRefusal(runtime, host, adapter)
      const result = await runtime.run(path, ["hooks", "ENOSYS"], {
        ...options,
        programs: CommandPrograms.GUEST,
      })
      assertContinuationSuccess("hooks", result)
      checkPids(adapter)
    }
  })
}

async function ordinaryStart(host: ContinuationHost) {
  const { bytes, receipt } = host.fixtures.ordinaryStart!
  if (receipt.fork !== null) throw new Error("Expected ordinary startup fixture")
  const result = await withContinuation({ ...host, source: bytes, prepared: receipt }, (runtime) =>
    runtime.run(CONTINUATION_PATH, [], options),
  )
  if (
    result.exit?.kind !== ProcessExitKind.EXITED ||
    result.exit.code !== 0 ||
    result.stopRequested
  )
    throw new Error(`Ordinary initializer did not run: ${JSON.stringify(result)}`)
}

export const admissionCases: readonly ContinuationCase[] = [
  { name: "receipt", run: receipt },
  { name: "unqualified", run: unqualified },
  { name: "ordinary-start", run: ordinaryStart },
  invalidRaw("badSignature"),
  invalidRaw("residual"),
  invalidPrepared("start", (host) => addStartSection(host.source, ContinuationAbi.exports.root)),
  invalidPrepared("abi", (host) => host.raw.abi!),
  invalidPrepared("missing rewind", (host) => host.raw.missingRewind!),
  invalidPrepared("surviving intrinsic", (host) => host.raw.surviving!),
]
