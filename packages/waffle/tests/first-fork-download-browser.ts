import { createBrokerWith } from "../browser/process-broker.js"
import { installContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import { createRuntime, RuntimeFileError, type Runtime } from "../index.js"
import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import { startHostTimer, type StartTimer } from "../interrupt/wafflify.js"
import type { RunningCommand } from "../proc/start-command.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  STALLED,
  StallEnd,
  type FileFailure,
  type FirstForkReport,
  type ForkPlan,
} from "./fixtures/first-fork-protocol.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

/** Ends the first download of a page, which stalls, as soon as all its forks wait for it. */
class Stall {
  private readonly joined = Promise.withResolvers<void>()
  private waiting = 0
  private limits = 0

  constructor(
    private readonly end: StallEnd,
    private readonly forks: number,
  ) {}

  readonly startDownloadLimit: StartTimer = (expire, ms) => {
    if (this.limits++ > 0) return startHostTimer(expire, ms)
    if (this.end === StallEnd.LIMIT) void this.reached().then(expire)
    return () => {}
  }

  /** The runtime's own driver load is shared, so each program is counted as it joins. */
  async watch(runtime: Runtime): Promise<void> {
    await installContinuationHooks(runtime, {
      companionSynthesize: (_record, run) => {
        const prepared = run()
        if (++this.waiting === this.forks) this.joined.resolve()
        return prepared
      },
    })
  }

  async stop(commands: readonly RunningCommand[]): Promise<void> {
    if (this.end !== StallEnd.KILL) return
    await this.reached()
    await Promise.all(commands.map((command) => command.kill()))
  }

  private async reached(): Promise<void> {
    await this.joined.promise
    await fetch(STALLED)
  }
}

/** @browserEntry Runs programs that each fork. */
export async function runFirstForks(
  guests: readonly WafflifyResult[],
  { batches, observe, stall: end }: ForkPlan,
): Promise<FirstForkReport> {
  const failures: FileFailure[] = []
  const onError = (error: unknown) => {
    if (!(error instanceof RuntimeFileError)) throw error
    const { url, reason, status, cause } = error
    failures.push({ url, reason, status, hasCause: cause instanceof Error })
  }
  const stall = end && new Stall(end, batches[0]!.length)
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: `/${runtimeHostEntries.fs}`,
      notification: `/${runtimeHostEntries.notification}`,
      preview1: `/${runtimeHostEntries.preview1}`,
      processOwner: `/${runtimeHostEntries.processOwner}`,
    },
    ...(observe ? { onError } : {}),
    ...(stall ? { processHost: (options) => createBrokerWith(options, stall) } : {}),
  })
  try {
    const programs = guests.map(({ bytes, receipt }, index) => ({
      path: `/bin/fork-${index}`,
      source: async () => bytes,
      prepared: receipt,
    }))
    await installPrograms(runtime, [defineProgramPackage({ name: "first-fork", programs })])
    await stall?.watch(runtime)
    const codes: (number | null)[] = []
    for (const [index, batch] of batches.entries()) {
      const commands = batch.map((guest) => runtime.spawn(`/bin/fork-${guest}`))
      if (index === 0) await stall?.stop(commands)
      const results = await Promise.all(commands.map(({ result }) => result))
      codes.push(...results.map(({ exit }) => exit?.code ?? null))
    }
    return { codes, failures }
  } finally {
    await runtime.dispose()
  }
}
