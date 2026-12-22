import { createRuntime } from "../index.js"
import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import { wafflifyCompanionMemoryBytes } from "../memory/wafflify-limits.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

export interface RefusedForkReport {
  /** The program's exit code, which is the errno its `fork` got. */
  readonly code: number | null
  readonly errors: readonly string[]
  readonly fromCompiler: boolean
  /** Memories in the page's ledger as large as the one Wafflify gets for this program. */
  readonly wafflifyMemories: number
}

const PATH = "/bin/fork"

/** @browserEntry Runs a program that forks once, `runs` times in one runtime. */
export async function runRefusedForks(
  { bytes, receipt }: WafflifyResult,
  runs: number,
): Promise<RefusedForkReport[]> {
  let heard: Error[] = []
  const wafflifyBytes = wafflifyCompanionMemoryBytes(bytes.byteLength)
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: `/${runtimeHostEntries.fs}`,
      notification: `/${runtimeHostEntries.notification}`,
      preview1: `/${runtimeHostEntries.preview1}`,
      processOwner: `/${runtimeHostEntries.processOwner}`,
    },
    onError: (error) => heard.push(error as Error),
  })
  try {
    const programs = [{ path: PATH, source: async () => bytes, prepared: receipt }]
    await installPrograms(runtime, [defineProgramPackage({ name: "refused-fork", programs })])
    const reports: RefusedForkReport[] = []
    for (let run = 0; run < runs; run++) {
      heard = []
      const { exit } = await runtime.run(PATH)
      const { holders } = runtime.sharedMemory.snapshot()
      reports.push({
        code: exit?.code ?? null,
        errors: heard.map(String),
        fromCompiler: heard.every(({ cause }) => cause instanceof WebAssembly.CompileError),
        wafflifyMemories: holders.filter(({ declaredBytes }) => declaredBytes >= wafflifyBytes)
          .length,
      })
    }
    return reports
  } finally {
    await runtime.dispose()
  }
}
