import { createBrokerWith, type BrokerStrategies } from "../browser/process-broker.js"
import { installContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import { createRuntime, RuntimeFileError, type Runtime } from "../index.js"
import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import { startHostTimer, type StartTimer } from "../interrupt/wafflify.js"
import type { RunningCommand } from "../proc/start-command.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  DRIVER,
  LAUNCHER_FAILURE,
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
  private readonly headers = Promise.withResolvers<void>()
  private readonly hostFetch = globalThis.fetch
  private waiting = 0
  private limits = 0

  constructor(
    private readonly plan: NonNullable<ForkPlan["stall"]>,
    private readonly forks: number,
  ) {}

  readonly startDownloadLimit: StartTimer = (expire, ms) => {
    if (this.limits++ > 0) return startHostTimer(expire, ms)
    if (this.plan.end === StallEnd.LIMIT) void this.reached().then(expire)
    return () => {}
  }

  /** The runtime's own driver load is shared, so each program is counted as it joins. */
  async watch(runtime: Runtime): Promise<void> {
    if (this.plan.partway) globalThis.fetch = this.observedFetch
    await installContinuationHooks(runtime, {
      companionSynthesize: (_record, run) => {
        const prepared = run()
        if (++this.waiting === this.forks) this.joined.resolve()
        return prepared
      },
    })
  }

  async stop(commands: readonly RunningCommand[]): Promise<void> {
    if (this.plan.end !== StallEnd.KILL) return
    await this.reached()
    await Promise.all(commands.map((command) => command.kill()))
  }

  release(): void {
    globalThis.fetch = this.hostFetch
  }

  /** The server has sent what it sends, and the page has the headers if there are any. */
  private async reached(): Promise<void> {
    await this.joined.promise
    await this.hostFetch.call(globalThis, STALLED)
    if (this.plan.partway) await this.headers.promise
  }

  private readonly observedFetch: typeof fetch = Object.assign(
    async (...request: Parameters<typeof fetch>) => {
      const response = await this.hostFetch.apply(globalThis, request)
      if (new URL(response.url).pathname === DRIVER) this.headers.resolve()
      return response
    },
    { preconnect: this.hostFetch.preconnect },
  )
}

/** Fails the first load of the page's fork code, as an import does when its file is cut off. */
function failingLauncher(): BrokerStrategies {
  let loads = 0
  return {
    importRestoreLauncher: async () => {
      if (++loads === 1) throw new TypeError(LAUNCHER_FAILURE)
      return import("../browser/process-broker/continuation/launch.js")
    },
  }
}

/** @browserEntry Runs programs that each fork. */
export async function runFirstForks(
  guests: readonly WafflifyResult[],
  { batches, observe, stall: plan, launcherFails }: ForkPlan,
): Promise<FirstForkReport> {
  const failures: FileFailure[] = []
  const errors: string[] = []
  const onError = (error: unknown) => {
    if (!(error instanceof RuntimeFileError)) {
      errors.push(error instanceof Error ? error.message : String(error))
      return
    }
    const { url, reason, status, cause } = error
    failures.push({ url, reason, status, hasCause: cause instanceof Error })
  }
  const stall = plan && new Stall(plan, batches[0]!.length)
  const strategies = launcherFails ? failingLauncher() : stall
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: `/${runtimeHostEntries.fs}`,
      notification: `/${runtimeHostEntries.notification}`,
      preview1: `/${runtimeHostEntries.preview1}`,
      processOwner: `/${runtimeHostEntries.processOwner}`,
    },
    ...(observe ? { onError } : {}),
    ...(strategies ? { processHost: (options) => createBrokerWith(options, strategies) } : {}),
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
    return { codes, failures, errors }
  } finally {
    stall?.release()
    await runtime.dispose()
  }
}
