import { createRuntime, RuntimeFileError } from "../index.js"
import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { FileFailure, FirstForkReport } from "./fixtures/first-fork-protocol.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

/**
 * @browserEntry Runs each of `batches` once the one before it ended, and every program of a batch
 * at once. Each program forks. `observe` listens with `onError`.
 */
export async function runFirstForks(
  guests: readonly WafflifyResult[],
  batches: readonly (readonly number[])[],
  observe: boolean,
): Promise<FirstForkReport> {
  const failures: FileFailure[] = []
  const onError = (error: unknown) => {
    if (!(error instanceof RuntimeFileError)) throw error
    const { url, reason, status, cause } = error
    failures.push({ url, reason, status, hasCause: cause instanceof Error })
  }
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: `/${runtimeHostEntries.fs}`,
      notification: `/${runtimeHostEntries.notification}`,
      preview1: `/${runtimeHostEntries.preview1}`,
      processOwner: `/${runtimeHostEntries.processOwner}`,
    },
    ...(observe ? { onError } : {}),
  })
  try {
    const programs = guests.map(({ bytes, receipt }, index) => ({
      path: `/bin/fork-${index}`,
      source: async () => bytes,
      prepared: receipt,
    }))
    await installPrograms(runtime, [defineProgramPackage({ name: "first-fork", programs })])
    const codes: (number | null)[] = []
    for (const batch of batches) {
      const results = await Promise.all(batch.map((index) => runtime.run(`/bin/fork-${index}`)))
      codes.push(...results.map(({ exit }) => exit?.code ?? null))
    }
    return { codes, failures }
  } finally {
    await runtime.dispose()
  }
}
