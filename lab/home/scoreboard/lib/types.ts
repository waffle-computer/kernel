export const BrowserEngine = {
  CHROMIUM: "chromium",
  FIREFOX: "firefox",
  WEBKIT: "webkit",
} as const
export type BrowserEngine = (typeof BrowserEngine)[keyof typeof BrowserEngine]

export const WaffleFsMode = {
  OPFS: "opfs",
  MEMORY: "memory",
} as const
export type WaffleFsMode = (typeof WaffleFsMode)[keyof typeof WaffleFsMode]

export const Tier2Target = {
  WAFFLE: "waffle",
  WAFFLE_OPFS: "waffle-opfs",
  WAFFLE_MEMORY: "waffle-memory",
  WAFFLE_OS: "waffle-os",
  WAFFLE_OS_CDN: "waffle-os-cdn",
  WAFFLE_OS_LIVE: "waffle-os-live",
  UNKERNEL: "unkernel",
  BROWSERPOD: "browserpod",
  V86: "v86",
  WEBVM: "webvm",
  JSLINUX: "jslinux",
  CONTAINER2WASM: "container2wasm",
  WEBCONTAINERS: "webcontainers",
} as const
export type Tier2Target = (typeof Tier2Target)[keyof typeof Tier2Target]

export interface SummaryStats {
  readonly count: number
  readonly minMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
  readonly meanMs: number
  readonly iqrMs: number
  readonly samplesMs: readonly number[]
}

export interface AssetSizeEntry {
  readonly name: string
  readonly category: "waffle-runtime" | "waffle-gpu" | "waffle-network" | "waffle-program"
  readonly rawBytes: number
  readonly gzipBytes: number
  readonly brotliBytes: number
  readonly notes?: string
}

export interface ForkExecPhaseBreakdown {
  readonly mode: "continuation-fork-then-exec" | "phase1-fork-exec" | "direct-spawn"
  readonly iterations: number
  readonly workersConstructedTotal: number
  readonly workersConstructedPerCommand: number
  readonly peakConcurrentWorkers: number
  readonly forkCaptureMs: SummaryStats
  readonly forkWorkerStartupMs: SummaryStats
  readonly forkRestoreMs: SummaryStats
  readonly execPreloadAndCompileMs: SummaryStats
  readonly execWorkerStartupMs: SummaryStats
  readonly execInstantiateAndRunMs: SummaryStats
  readonly exitAndReapMs: SummaryStats
  readonly parentWaitAndNextForkMs: SummaryStats
  readonly endToEndCommandMs: SummaryStats
}

export interface MemoryReservationReport {
  readonly stage: string
  readonly reservedBytes: number
  readonly awaitingReleaseBytes: number
  readonly uncollectedBytes: number
  readonly debtBytes: number
  readonly totalDeclaredBytes: number
  readonly totalGrownBytes: number
  readonly holderCount: number
  readonly byLabel: Readonly<Record<string, { count: number; declaredBytes: number; grownBytes: number }>>
  readonly uaMemoryBytes?: number
  readonly activeWorkers?: number
}

export interface Tier1EngineReport {
  readonly engine: BrowserEngine
  readonly browserVersion: string
  readonly userAgent: string
  readonly waffleCommit: string
  readonly fsMode?: WaffleFsMode
  readonly coldBoot: {
    readonly runtimeInitMs: SummaryStats
    readonly firstMinimalSpawnMs: SummaryStats
    readonly firstDashPromptMs: SummaryStats
    readonly firstBashPromptMs: SummaryStats
  }
  readonly forkExec: {
    readonly directSpawnColdMs: number
    readonly directSpawnWarm20: SummaryStats
    readonly dashClearColdMs: number
    readonly dashClearWarm20TotalMs: number
    readonly dashClearWarm20PerCmdMs: number
    readonly dashClearWarm20PerIter: SummaryStats
    readonly dashWhichColdMs: number
    readonly dashWhichWarm20TotalMs: number
    readonly dashWhichWarm20PerCmdMs: number
    readonly bashClearColdMs: number
    readonly bashClearWarm20TotalMs: number
    readonly bashClearWarm20PerCmdMs: number
    readonly bashClearWarm20PerIter: SummaryStats
    readonly bashWhichColdMs: number
    readonly bashWhichWarm20TotalMs: number
    readonly bashWhichWarm20PerCmdMs: number
  }
  readonly phaseBreakdown: {
    readonly dashClear: ForkExecPhaseBreakdown
    readonly bashClear: ForkExecPhaseBreakdown
    readonly directSpawn: ForkExecPhaseBreakdown
  }
  readonly pipelines: {
    readonly dashMinimal4StageColdMs: number
    readonly dashMinimal4StageWarm: SummaryStats
    readonly bashMinimal4StageColdMs: number
    readonly bashMinimal4StageWarm: SummaryStats
    readonly dashData4StageWarm: SummaryStats
    readonly bashData4StageWarm: SummaryStats
    readonly peakWorkersObserved: number
  }
  readonly memory: {
    readonly idleAfterBoot: MemoryReservationReport
    readonly afterForkChurn: MemoryReservationReport
    readonly peakPipeline: MemoryReservationReport
    readonly iosBounded512MiBCheck: {
      readonly admitted: boolean
      readonly reservedAtIdleBytes: number
      readonly budgetBytes: number
      readonly notes: string
    }
  }
  readonly macro: {
    readonly shellLoop50kMs: SummaryStats
    readonly sha256_4MiB_Ms: SummaryStats
    readonly sort20kLinesMs: SummaryStats
    readonly fsCreate200FilesMs: SummaryStats
    readonly fsWalk200FilesMs: SummaryStats
    readonly grepSearch200FilesMs?: SummaryStats
    readonly rgSearch200FilesMs: SummaryStats
    readonly pythonComputeMs: SummaryStats
    readonly gitWorkflowMs: SummaryStats
    readonly checksums: Readonly<Record<string, string>>
  }
}

export interface NetworkTransferSummary {
  readonly requestCount: number
  readonly encodedWireBytes: number
  readonly decodedBodyBytes: number
  readonly wasmEncodedBytes: number
  readonly jsEncodedBytes: number
  readonly imageOrDataEncodedBytes: number
  readonly networkFetchWallMs?: number
  readonly notes?: string
}

export interface CompressedAssetBreakdownEntry {
  readonly rawBytes: number
  readonly gzipBytes: number
  readonly brotliBytes?: number
}

export interface CompressedTransferSummary {
  readonly rawBytes: number
  readonly gzipBytes: number
  readonly brotliBytes?: number
  readonly breakdown?: Readonly<Record<string, CompressedAssetBreakdownEntry>>
  readonly notes?: string
}

export interface BootBreakdown {
  readonly totalMs: number
  readonly timeToPromptVisibleMs?: number
  readonly interactiveEchoMs?: number
  readonly networkFetchMs?: number
  readonly computeAndBootMs?: number
  readonly notes?: string
}

export interface ProcessMemorySample {
  readonly jsHeapUsedBytes?: number
  readonly jsHeapTotalBytes?: number
  readonly uaSpecificMemoryBytes?: number
  readonly browserTreeRssBytes?: number
  readonly browserTreePssBytes?: number
  readonly baselineBlankPssBytes?: number
  readonly deltaPssBytes?: number
}

export interface MetricResult {
  readonly status: "ok" | "na" | "error"
  readonly valueMs?: number
  readonly perItemMs?: number
  readonly stats?: SummaryStats
  readonly checksum?: string
  readonly reason?: string
}

export interface Tier2TargetReport {
  readonly target: Tier2Target
  readonly displayName: string
  readonly version: string
  readonly sourceUrlOrPath: string
  readonly executionMode: "local-offline" | "live-public-demo" | "cdn-sdk"
  readonly fsMode?: WaffleFsMode | "tmpfs" | "disk"
  readonly browserEngine: BrowserEngine
  readonly browserVersion: string
  readonly status: "ok" | "partial" | "blocked" | "error"
  readonly error?: string
  readonly notes: readonly string[]
  readonly coldBootToPromptMs?: number
  readonly coldBootSamplesMs?: readonly number[]
  readonly coldBootStats?: SummaryStats
  readonly bootBreakdown?: BootBreakdown
  readonly transferToPrompt?: NetworkTransferSummary
  readonly transferCompressed?: CompressedTransferSummary
  readonly memoryAtPrompt?: ProcessMemorySample
  readonly memoryPeak?: ProcessMemorySample
  readonly warmReloadBootToPromptMs?: number
  readonly warmReloadBootSamplesMs?: readonly number[]
  readonly warmReloadBootStats?: SummaryStats
  readonly warmReloadBootBreakdown?: BootBreakdown
  readonly warmReloadTransferToPrompt?: NetworkTransferSummary
  readonly warmReloadMemoryAtPrompt?: ProcessMemorySample
  readonly workloads: {
    readonly clearCold?: MetricResult
    readonly clearWarm20?: MetricResult
    readonly extCmdWarm20?: MetricResult
    readonly pipelineMinimal4Stage?: MetricResult
    readonly pipelineData4Stage?: MetricResult
    readonly shellLoop50k?: MetricResult
    readonly sha256_4MiB?: MetricResult
    readonly sort20kLines?: MetricResult
    readonly fsCreateAndWalk200?: MetricResult
    readonly fsCopyAndWalk200?: MetricResult
    readonly grep200Files?: MetricResult
    readonly rg200Files?: MetricResult
    readonly rgOrGrep200Files?: MetricResult
    readonly pythonCompute?: MetricResult
    readonly gitWorkflow?: MetricResult
  }
}

export interface HostMetadata {
  readonly timestampUtc: string
  readonly hostname: string
  readonly os: string
  readonly arch: string
  readonly cpuModel: string
  readonly cpuLogicalCores: number
  readonly totalMemoryBytes: number
  readonly bunVersion: string
  readonly loadAvgBefore: string
  readonly loadAvgAfter?: string
  readonly heavyRunnerStatusBefore: string
  readonly heavyRunnerStatusAfter?: string
  readonly waffleCheckoutPath: string
  readonly waffleHeadSha: string
  readonly waffleDirty: boolean
}
