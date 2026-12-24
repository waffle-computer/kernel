import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  CommandCleanupError,
  confirmsRetirement,
  retireCommandGroup,
  startOwned,
} from "../scripts/owned-command.ts"
import productionKnipConfig, {
  buildProductionKnipConfig,
  runProductionKnip,
} from "../tooling/owners/knip-production.ts"
import { eagerFiles } from "../tooling/owners/graph.ts"
import { packageRoot, productionFiles } from "../tooling/owners/map.ts"
import {
  analyzeReachability,
  formatReachReport,
  type ReachReport,
} from "../tooling/owners/reach.ts"

/**
 * Starts tasks inside one drain, awaits every started sibling to retirement, and rethrows any
 * `CommandCleanupError` ahead of ordinary failures so callers never delete scratch on unretired work.
 */
async function settledAll<T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const promises: Promise<unknown>[] = []
  for (const task of tasks) {
    let failedSync = false
    try {
      promises.push(task())
    } catch (error) {
      failedSync = true
      promises.push(Promise.reject(error))
    }
    if (failedSync) break
  }
  const results = await Promise.allSettled(promises)
  const values: unknown[] = []
  let cleanupError: CommandCleanupError | undefined
  let firstError: unknown
  let failed = false
  for (const item of results) {
    if (item.status === "fulfilled") {
      values.push(item.value)
      continue
    }
    if (item.reason instanceof CommandCleanupError) cleanupError ??= item.reason
    if (!failed) {
      failed = true
      firstError = item.reason
    }
  }
  if (cleanupError) throw cleanupError
  if (failed) throw firstError
  return values as { [K in keyof T]: Awaited<ReturnType<T[K]>> }
}

async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  expect((caught as Error).message).toMatch(pattern)
}

async function withTempFixture<T>(
  files: Record<string, string>,
  run: (root: string, manifestPath: string) => Promise<T> | T,
): Promise<T> {
  const root = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-owners-reach-"),
  )
  let cleanupError: CommandCleanupError | undefined
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, relPath)
      mkdirSync(dirname(fullPath), { recursive: true })
      writeFileSync(fullPath, content, "utf8")
    }
    return await run(root, join(root, "package.json"))
  } catch (error) {
    if (error instanceof CommandCleanupError) cleanupError = error
    throw error
  } finally {
    if (cleanupError || !confirmsRetirement()) {
      console.error(
        `Retained owners-reach fixture scratch: ${root}`,
        cleanupError ?? "nested owner",
      )
    } else {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function syntheticReachFiles(): Record<string, string> {
  return {
    "package.json": JSON.stringify(
      {
        name: "synthetic-reach-fixture",
        type: "module",
        exports: {
          ".": {
            types: "./core/types-only.ts",
            default: "./index.ts",
            bun: "./core/shadowed.ts",
          },
          "./anon": {
            types: "./core/anon.ts",
            bun: "./core/anon.ts",
          },
          "./tooling": { bun: "./tooling/cli.ts" },
          "./scripts": { bun: "./scripts/run.ts" },
          "./tests": { bun: "./tests/entry.ts" },
        },
      },
      null,
      2,
    ),
    "index.ts": [
      'import "./core/side-effect.ts";',
      'import "./core/default-alias.ts";',
      'import "./core/default-write.ts";',
      'import { Duo, dispatchGenericReceiver, dispatchReceiver, usedFn, type UsedType } from "./core/live.ts";',
      'import { liveGroupFn, onlyDead } from "./group/helpers.ts";',
      "export function boot(input: UsedType): number {",
      `  void new Worker(new ${"URL"}("./browser/bg-worker.ts", import.meta.url), { type: "module" });`,
      "  return usedFn(input) + Duo.used() + liveGroupFn() + dispatchReceiver() + dispatchGenericReceiver().length;",
      "}",
      "function deadFacade(): number {",
      "  return onlyDead();",
      "}",
      "void (false && deadFacade());",
    ].join("\n"),
    "browser/bg-worker.ts": ["function startBg(): void {}", "startBg();"].join("\n"),
    "core/side-effect.ts": [
      "function installsDefault(): number { return 1; }",
      "function installsNamed(): number { return 2; }",
      "export const namedEffect = installsNamed();",
      "export default installsDefault();",
    ].join("\n"),
    "core/default-alias.ts": [
      "function bareDefaultAlias(): number { return 3; }",
      "export default bareDefaultAlias;",
    ].join("\n"),
    "core/default-write.ts": [
      "let defaultCurrent = 1;",
      "const defaultIncrement = 2;",
      "export default (defaultCurrent += defaultIncrement);",
    ].join("\n"),
    "core/live-types.ts": "export type SharedLiveType = string;\n",
    "core/live.ts": [
      'import type { SharedLiveType } from "./live-types.ts";',
      "export interface UsedType { readonly value: number; readonly tag?: SharedLiveType }",
      "export type TestOnlyType = { readonly flag: boolean };",
      "export type UnusedType = { readonly neverUsed: string };",
      "export interface OverloadOnlyType { readonly tag: string }",
      "interface Receiver { read(): number; accept?(): number }",
      "class BaseReceiver implements Receiver { read(): number { return 1; } }",
      "class ChildReceiver extends BaseReceiver {",
      "  override read(): number { return 2; }",
      "  accept(): number { return 3; }",
      "  unusedChildMethod(): number { return 4; }",
      "}",
      "function callReceiver(receiver: Receiver): number {",
      "  return receiver.read() + (receiver.accept?.() ?? 0);",
      "}",
      "export function dispatchReceiver(): number { return callReceiver(new ChildReceiver()); }",
      "interface GenericReceiver<T> { read(): T; accept?(): T }",
      "class GenericBase<T> implements GenericReceiver<T> {",
      "  constructor(protected readonly val: T) {}",
      "  read(): T { return this.val; }",
      "}",
      "class MidReceiver<T> extends GenericBase<T> {}",
      "class GenericChild extends MidReceiver<string> {",
      "  override read(): string { return this.val; }",
      "  accept(): string { return this.val; }",
      "  unusedGenericChildMethod(): string { return this.val; }",
      "}",
      "function callGenericReceiver(receiver: GenericReceiver<string>): string {",
      "  return receiver.read() + (receiver.accept?.() ?? '');",
      "}",
      "export function dispatchGenericReceiver(): string { return callGenericReceiver(new GenericChild('ok')); }",
      "function installEffect(): number { return 7; }",
      "export const effect = installEffect();",
      "function aliasTarget(): number { return 8; }",
      "export const deadAlias = aliasTarget;",
      "function initStaticField(): number { return 9; }",
      "function runStaticBlock(): void {}",
      "class UnusedStatic {",
      "  static readonly tok = initStaticField();",
      "  static { runStaticBlock(); }",
      "}",
      "export class Duo { static used() { return 1; } used() { return 2; } }",
      "export function deadOverloaded(arg: OverloadOnlyType): void;",
      "export function deadOverloaded(arg: number): void;",
      "export function deadOverloaded(arg: OverloadOnlyType | number): void { void arg; }",
      "export class LiveService {",
      "  liveMethod(): number { return 1; }",
      "  testOnlyMethod(): number { return this.testOnlyHelper(); }",
      "  private testOnlyHelper(): number { return 2; }",
      "  unusedMethod(): number { return 3; }",
      "}",
      "export function usedFn(input: UsedType): number {",
      "  const service = new LiveService();",
      "  return input.value + service.liveMethod();",
      "}",
      "export function testOnlyFn(service: LiveService, flag: TestOnlyType): number {",
      "  return flag.flag ? service.testOnlyMethod() : 0;",
      "}",
      "export function unreferencedFn(): number { return 42; }",
    ].join("\n"),
    "core/anon.ts": [
      "export default class {",
      "  livePublic(): number { return 1; }",
      "  private unusedPrivate(): number { return 2; }",
      "}",
    ].join("\n"),
    "core/test-facade.ts": [
      'import { onlyTest } from "../group/helpers.ts";',
      "export function testFacade(): number { return onlyTest(); }",
    ].join("\n"),
    "group/helpers.ts": [
      "export function liveGroupFn(): number { return 1; }",
      "export function onlyDead(): number { return 2; }",
      "export function onlyTest(): number { return 3; }",
    ].join("\n"),
    "core/orphan.ts": "export function orphanFn(): number { return 99; }\n",
    "core/shadowed.ts": "export function shadowedFn(): number { return 10; }\n",
    "core/types-only.ts": "export interface TypesOnlyExport { readonly a: number }\n",
    "core/tool-only.ts": "export function toolOnlyFn(): number { return 11; }\n",
    "core/script-only.ts": "export function scriptOnlyFn(): number { return 12; }\n",
    "core/test-only.ts": "export function testEntryOnlyFn(): number { return 13; }\n",
    "tooling/cli.ts": [
      'import { toolOnlyFn } from "../core/tool-only.ts";',
      'import { unreferencedFn } from "../core/live.ts";',
      "export function runTool(): number { return toolOnlyFn() + unreferencedFn(); }",
    ].join("\n"),
    "scripts/run.ts": [
      'import { scriptOnlyFn } from "../core/script-only.ts";',
      "export function runScript(): number { return scriptOnlyFn(); }",
    ].join("\n"),
    "tests/entry.ts": [
      'import { testEntryOnlyFn } from "../core/test-only.ts";',
      "void testEntryOnlyFn();",
    ].join("\n"),
    "tests/live.test.ts": [
      'import { LiveService, testOnlyFn, type TestOnlyType } from "../core/live.ts";',
      'import { testFacade } from "../core/test-facade.ts";',
      "const svc = new LiveService();",
      "const cfg: TestOnlyType = { flag: true };",
      "void testOnlyFn(svc, cfg);",
      "void testFacade();",
    ].join("\n"),
  }
}

interface KnipJsonReport {
  readonly issues: readonly {
    readonly file: string
    readonly files: readonly { readonly name: string }[]
  }[]
}

function knipUnusedFiles(report: KnipJsonReport): string[] {
  const unused: string[] = []
  for (const issue of report.issues) {
    for (const item of issue.files) unused.push(item.name)
  }
  return unused
}

async function assertKnipFixture(root: string, manifestPath: string): Promise<void> {
  const synthetic = buildProductionKnipConfig(manifestPath)
  expect(synthetic.entry).toEqual(["browser/bg-worker.ts!", "core/anon.ts!", "index.ts!"])

  const jsonOutput = await runProductionKnip({
    manifestPath,
    extraArgs: ["--reporter", "json"],
  })
  const unusedFiles = knipUnusedFiles(JSON.parse(jsonOutput) as KnipJsonReport)
  expect(unusedFiles).toContain("core/orphan.ts")
  expect(unusedFiles).toContain("core/shadowed.ts")
  expect(unusedFiles).toContain("core/types-only.ts")
  expect(unusedFiles).toContain("core/tool-only.ts")
  expect(unusedFiles).toContain("core/script-only.ts")
  expect(unusedFiles).toContain("core/test-only.ts")
  expect(unusedFiles).not.toContain("index.ts")
  expect(unusedFiles).not.toContain("core/live.ts")
  expect(unusedFiles).not.toContain("browser/bg-worker.ts")

  const livePath = join(root, "core/live.ts")
  const beforeLive = readFileSync(livePath, "utf8")
  await expectRejects(
    runProductionKnip({ manifestPath, extraArgs: ["--fix"] }),
    /disallowed or mutating option/,
  )
  await expectRejects(
    runProductionKnip({ manifestPath, extraArgs: ["--allow-remove-files"] }),
    /disallowed or mutating option/,
  )
  await expectRejects(
    runProductionKnip({ manifestPath, extraArgs: ["--reporter", "./custom.ts"] }),
    /disallowed reporter/,
  )
  await expectRejects(
    runProductionKnip({ manifestPath, extraArgs: ["--reporter=./custom.ts"] }),
    /disallowed reporter/,
  )

  const cliFix = await startOwned(
    [process.execPath, "run", "report:unused:production", "--manifest", manifestPath, "--fix"],
    { cwd: packageRoot, output: "pipe", timeoutMs: SUBPROCESS_HANG_CAP_MS },
  ).result
  expect(cliFix.exitCode).not.toBe(0)
  expect(cliFix.stderr).toContain("disallowed or mutating option")
  expect(readFileSync(livePath, "utf8")).toBe(beforeLive)
}

async function assertReachFixture(manifestPath: string): Promise<void> {
  const full = analyzeReachability({ manifestPath })
  expect(full.exportRoots).toEqual(["core/anon.ts", "index.ts"])
  expect(full.workerEntries).toEqual(["browser/bg-worker.ts"])
  expect(full.unreachableFiles).toContain("core/orphan.ts")
  expect(full.unreachableFiles).toContain("core/shadowed.ts")
  expect(full.unreachableFiles).toContain("core/types-only.ts")
  expect(full.unreachableFiles).not.toContain("core/live-types.ts")
  expect(full.unreachableFiles).not.toContain("browser/bg-worker.ts")

  const testOnlyNames = full.testOnly.map((item) => item.name)
  expect(testOnlyNames).toContain("testOnlyFn")
  expect(testOnlyNames).toContain("TestOnlyType")
  expect(testOnlyNames).toContain("LiveService.testOnlyMethod")
  expect(testOnlyNames).toContain("LiveService.testOnlyHelper")
  expect(testOnlyNames).toContain("testFacade")
  expect(testOnlyNames).toContain("onlyTest")
  expect(testOnlyNames).not.toContain("usedFn")
  expect(testOnlyNames).not.toContain("LiveService.liveMethod")
  expect(testOnlyNames).not.toContain("UsedType")

  const untested = analyzeReachability({ manifestPath, tests: false })
  expect(untested.testOnly).toEqual([])
  expect(untested.unreferenced.map((item) => item.name)).toContain("testOnlyFn")
  expect(untested.summary.liveDeclarations).toBe(full.summary.liveDeclarations)

  const directTestOnly = full.testOnly.find((item) => item.name === "testOnlyFn")
  expect(directTestOnly?.testFiles).toEqual(["tests/live.test.ts"])

  const transitiveTestOnly = full.testOnly.find((item) => item.name === "onlyTest")
  expect(transitiveTestOnly?.transitiveTestOnly).toBe(true)

  const unreferencedNames = full.unreferenced.map((item) => item.name)
  expect(unreferencedNames).toContain("unreferencedFn")
  expect(unreferencedNames).toContain("UnusedType")
  expect(unreferencedNames).toContain("LiveService.unusedMethod")
  expect(unreferencedNames).toContain("orphanFn")
  expect(unreferencedNames).toContain("onlyDead")
  // Eager module, static and default-export call initializers keep callees live
  expect(unreferencedNames).toContain("effect")
  expect(unreferencedNames).not.toContain("installEffect")
  expect(unreferencedNames).toContain("deadAlias")
  expect(unreferencedNames).toContain("aliasTarget")
  expect(unreferencedNames).toContain("UnusedStatic")
  expect(unreferencedNames).not.toContain("initStaticField")
  expect(unreferencedNames).not.toContain("runStaticBlock")
  expect(unreferencedNames).toContain("namedEffect")
  expect(unreferencedNames).not.toContain("installsNamed")
  expect(unreferencedNames).not.toContain("installsDefault")
  expect(unreferencedNames).toContain("bareDefaultAlias")
  expect(unreferencedNames).not.toContain("defaultCurrent")
  expect(unreferencedNames).not.toContain("defaultIncrement")
  // Inherited `implements` interface dispatch keeps overridden and optional interface methods live
  expect(unreferencedNames).not.toContain("ChildReceiver.read")
  expect(unreferencedNames).not.toContain("ChildReceiver.accept")
  expect(unreferencedNames).toContain("ChildReceiver.unusedChildMethod")
  expect(unreferencedNames).not.toContain("GenericChild.read")
  expect(unreferencedNames).not.toContain("GenericChild.accept")
  expect(unreferencedNames).toContain("GenericChild.unusedGenericChildMethod")
  // Same-line static + instance methods, anonymous default class, and overload-only types
  expect(unreferencedNames).toContain("Duo.used")
  expect(unreferencedNames).toContain("default.unusedPrivate")
  expect(unreferencedNames).not.toContain("default.livePublic")
  expect(unreferencedNames).toContain("deadOverloaded")
  expect(unreferencedNames).toContain("OverloadOnlyType")
  expect(unreferencedNames).not.toContain("boot")
  expect(unreferencedNames).not.toContain("startBg")
  expect(unreferencedNames).not.toContain("usedFn")
  expect(unreferencedNames).not.toContain("liveGroupFn")

  const summaryText = formatReachReport(full)
  expect(summaryText).toContain("Reachability discovery report")
  expect(summaryText).toContain("core/orphan.ts")
  expect(summaryText).toContain("testOnlyFn")
  expect(summaryText).toContain("unreferencedFn")

  const [fullRan, filteredRan] = await settledAll([
    () =>
      startOwned([process.execPath, "run", "report:reach", "--manifest", manifestPath, "--json"], {
        cwd: packageRoot,
        output: "pipe",
        timeoutMs: SUBPROCESS_HANG_CAP_MS,
      }).result,
    () =>
      startOwned(
        [process.execPath, "run", "report:reach", "--manifest", manifestPath, "group/", "--json"],
        { cwd: packageRoot, output: "pipe", timeoutMs: SUBPROCESS_HANG_CAP_MS },
      ).result,
  ] as const)
  expect(fullRan.exitCode, fullRan.stderr).toBe(0)
  expect(filteredRan.exitCode, filteredRan.stderr).toBe(0)
  const fullCli = JSON.parse(fullRan.stdout) as ReachReport
  const filteredCli = JSON.parse(filteredRan.stdout) as ReachReport
  expect(filteredCli.unreachableFiles).toEqual(
    fullCli.unreachableFiles.filter((file) => file.startsWith("group/")),
  )
  expect(filteredCli.testOnly).toEqual(
    fullCli.testOnly.filter((item) => item.file.startsWith("group/")),
  )
  expect(filteredCli.unreferenced).toEqual(
    fullCli.unreferenced.filter((item) => item.file.startsWith("group/")),
  )
  expect(filteredCli.testOnly.map((item) => item.name)).toEqual(["onlyTest"])
  expect(filteredCli.unreferenced.map((item) => item.name)).toEqual(["onlyDead"])
}

function findStagedDir(scratchRoot: string): string | undefined {
  return readdirSync(scratchRoot).find((name) => name.startsWith("waffle-knip-prod-"))
}

function readProcessCmdline(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "latin1").replaceAll("\0", " ")
  } catch {
    return ""
  }
}

function findLiveKnipPid(scratchRoot: string): number | undefined {
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue
      const cmdline = readProcessCmdline(entry)
      if (cmdline.includes(scratchRoot) && cmdline.includes("knip.production.json")) {
        return Number(entry)
      }
    }
    return undefined
  }
  const output = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" })
  for (const line of output.split("\n")) {
    if (!line.includes(scratchRoot) || !line.includes("knip.production.json")) continue
    const pid = Number(line.trim().split(/\s+/, 1)[0])
    if (Number.isInteger(pid) && pid > 0) return pid
  }
  return undefined
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Generous hang cap for full-package TypeScript/Knip subprocesses under parallel test runs. */
const SUBPROCESS_HANG_CAP_MS = 120_000
/** Hang cap for an interrupted `report:unused:production` process to clean up and exit. */
const KNIP_SIGNAL_EXIT_CAP_MS = SUBPROCESS_HANG_CAP_MS / 4
/** Hang cap for `report:unused:production` to stage its directory and launch Knip under CI load. */
const KNIP_STAGE_HANG_CAP_MS = SUBPROCESS_HANG_CAP_MS - KNIP_SIGNAL_EXIT_CAP_MS
/** Outer timeout for the SIGTERM/SIGINT cleanup test so it never clips the inner hang caps. */
const KNIP_SIGNAL_TEST_TIMEOUT_MS = SUBPROCESS_HANG_CAP_MS + KNIP_SIGNAL_EXIT_CAP_MS
/** Poll interval for readiness checks; avoids scanning `/proc` hundreds of times per second. */
const POLL_INTERVAL_MS = 50
/** Brief grace window to finish draining buffered stderr after a child exits early. */
const STDERR_FLUSH_CAP_MS = 1_000

const WaitOutcome = {
  matched: "matched",
  exited: "exited",
  timeout: "timeout",
} as const

const InterruptSignal = {
  sigint: "SIGINT",
  sigterm: "SIGTERM",
} as const

type InterruptSignalName = (typeof InterruptSignal)[keyof typeof InterruptSignal]

type WaitResult<T> =
  | { readonly kind: typeof WaitOutcome.matched; readonly value: T }
  | { readonly kind: typeof WaitOutcome.exited; readonly exitCode: number }
  | { readonly kind: typeof WaitOutcome.timeout; readonly elapsedMs: number }

interface CapturedStream {
  readonly read: () => string
  readonly done: Promise<void>
  readonly dispose: () => Promise<void>
}

async function drainReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: string[],
): Promise<void> {
  const decoder = new TextDecoder()
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      chunks.push(decoder.decode(next.value, { stream: true }))
    }
    const tail = decoder.decode()
    if (tail.length > 0) chunks.push(tail)
  } catch {
    // Stream may close abruptly when the subprocess group is retired.
  } finally {
    reader.releaseLock()
  }
}

function captureStream(stream: ReadableStream<Uint8Array>): CapturedStream {
  const chunks: string[] = []
  const reader = stream.getReader()
  let finished = false
  const done = drainReader(reader, chunks).finally(() => {
    finished = true
  })
  const dispose = async (): Promise<void> => {
    await Promise.race([done, Bun.sleep(STDERR_FLUSH_CAP_MS)])
    if (!finished) {
      await reader.cancel().catch(() => {})
      await done
    }
  }
  return { read: () => chunks.join(""), done, dispose }
}

async function waitUntil<T>(
  probe: () => T | undefined,
  exited: Promise<number>,
  timeoutMs: number,
): Promise<WaitResult<T>> {
  let exitCode: number | undefined
  let exitError: unknown
  let hasExitError = false
  const settledExit = exited.then(
    (code) => {
      exitCode = code
    },
    (error: unknown) => {
      exitError = error
      hasExitError = true
    },
  )
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  while (Date.now() < deadline && exitCode === undefined && !hasExitError) {
    const hit = probe()
    if (hit !== undefined) return { kind: WaitOutcome.matched, value: hit }
    await Promise.race([Bun.sleep(POLL_INTERVAL_MS), settledExit])
  }
  if (hasExitError) throw exitError
  if (exitCode !== undefined) return { kind: WaitOutcome.exited, exitCode }
  const finalHit = probe()
  if (finalHit !== undefined) return { kind: WaitOutcome.matched, value: finalHit }
  return { kind: WaitOutcome.timeout, elapsedMs: Date.now() - startedAt }
}

/**
 * Knip is held until a signal ends it. It needs about a second, and the tests beside this one keep
 * this process busy for longer, so otherwise it could come and go before anybody has looked.
 */
function spawnUnownedKnipCli(scratchRoot: string) {
  const held = `--preload=${Bun.fileURLToPath(new URL("./fixtures/held-knip.ts", import.meta.url))}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WAFFLE_SCRATCH_ROOT: scratchRoot,
    BUN_OPTIONS: [process.env.BUN_OPTIONS, held].filter(Boolean).join(" "),
  }
  delete env.WAFFLE_OWNED_COMMAND
  return Bun.spawn([process.execPath, "run", "report:unused:production"], {
    cwd: packageRoot,
    detached: true,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
}

async function formatWaitFailure<T>(
  phase: string,
  result: Exclude<WaitResult<T>, { readonly kind: typeof WaitOutcome.matched }>,
  signalCode: NodeJS.Signals | number | null,
  stderr: CapturedStream,
  timeoutMs: number,
): Promise<string> {
  if (result.kind === WaitOutcome.exited) {
    await Promise.race([stderr.done, Bun.sleep(STDERR_FLUSH_CAP_MS)])
    const detail = stderr.read().trim() || "<empty>"
    return `${phase}: child exited early (exitCode=${result.exitCode}, signal=${signalCode ?? "none"}): ${detail}`
  }
  const detail = stderr.read().trim() || "<empty>"
  return `${phase}: hit ${timeoutMs}ms hang cap after ${result.elapsedMs}ms (child still running): ${detail}`
}

async function waitForKnipStage<T>(
  phase: string,
  probe: () => T | undefined,
  child: ReturnType<typeof spawnUnownedKnipCli>,
  stderr: CapturedStream,
): Promise<T> {
  const result = await waitUntil(probe, child.exited, KNIP_STAGE_HANG_CAP_MS)
  if (result.kind === WaitOutcome.matched) return result.value
  const message = await formatWaitFailure(
    phase,
    result,
    child.signalCode,
    stderr,
    KNIP_STAGE_HANG_CAP_MS,
  )
  throw new Error(message)
}

async function assertInterruptedKnipCleansStage(signal: InterruptSignalName): Promise<void> {
  const scratchRoot = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-knip-sig-"),
  )
  const child = spawnUnownedKnipCli(scratchRoot)
  const stderr = captureStream(child.stderr)
  let knipPid: number | undefined
  try {
    if (signal === InterruptSignal.sigterm) {
      knipPid = await waitForKnipStage(
        `${signal} (findLiveKnipPid)`,
        () => findLiveKnipPid(scratchRoot),
        child,
        stderr,
      )
      expect(pidAlive(knipPid)).toBe(true)
    } else {
      await waitForKnipStage(
        `${signal} (findStagedDir)`,
        () => findStagedDir(scratchRoot),
        child,
        stderr,
      )
    }
    child.kill(signal)
    const settled = await Promise.race([
      child.exited.then(() => WaitOutcome.exited),
      Bun.sleep(KNIP_SIGNAL_EXIT_CAP_MS).then(() => WaitOutcome.timeout),
    ])
    expect(
      settled,
      `child did not exit within ${KNIP_SIGNAL_EXIT_CAP_MS}ms after ${signal}: ${stderr.read().trim() || "<empty>"}`,
    ).toBe(WaitOutcome.exited)
    await Promise.race([stderr.done, Bun.sleep(STDERR_FLUSH_CAP_MS)])
    expect(
      child.signalCode,
      `child ended with exit code ${child.exitCode} after ${signal}: ${stderr.read().trim() || "<empty>"}`,
    ).toBe(signal)
    if (knipPid !== undefined) expect(pidAlive(knipPid)).toBe(false)
    const remaining = readdirSync(scratchRoot).filter((name) =>
      name.startsWith("waffle-knip-prod-"),
    )
    expect(remaining).toEqual([])
  } finally {
    try {
      await retireCommandGroup(child.pid)
      const liveKnip = knipPid ?? findLiveKnipPid(scratchRoot)
      if (liveKnip !== undefined) await retireCommandGroup(liveKnip)
    } finally {
      await stderr.dispose()
      rmSync(scratchRoot, { recursive: true, force: true })
    }
  }
}

describe("production reachability discovery reports", () => {
  test.concurrent(
    "knip-production constrains Knip to resolved roots, rejects mutating flags and runs cleanly",
    async () => {
      const entries = productionKnipConfig.entry
      expect(entries).toContain("index.ts!")
      expect(entries).toContain("browser/worker/support.ts!")
      expect(entries.some((entry) => entry.startsWith("tests/"))).toBe(false)
      expect(entries.some((entry) => entry.startsWith("tooling/"))).toBe(false)

      const [, realRan] = await settledAll([
        () =>
          withTempFixture(syntheticReachFiles(), (root, manifestPath) =>
            assertKnipFixture(root, manifestPath),
          ),
        () =>
          startOwned([process.execPath, "run", "report:unused:production"], {
            cwd: packageRoot,
            output: "pipe",
            timeoutMs: SUBPROCESS_HANG_CAP_MS,
          }).result,
      ] as const)
      expect(realRan.exitCode, realRan.stderr).toBe(0)
      const realOutput = realRan.stdout
      expect(realOutput).toMatch(/Unused (files|exports|exported types)/)
      expect(realOutput).not.toContain("tests/")
      expect(realOutput).not.toContain("tooling/")
    },
    { timeout: SUBPROCESS_HANG_CAP_MS },
  )

  test.concurrent(
    "knip-production removes its staged directory on SIGTERM and SIGINT",
    async () => {
      await settledAll([
        () => assertInterruptedKnipCleansStage(InterruptSignal.sigterm),
        () => assertInterruptedKnipCleansStage(InterruptSignal.sigint),
      ] as const)
    },
    { timeout: KNIP_SIGNAL_TEST_TIMEOUT_MS },
  )

  test.concurrent(
    "reach.ts classifies files, initializers, heritage implements, overloads, defaults and preserves liveness under filters",
    async () => {
      const files = syntheticReachFiles()
      files["index.ts"] = files["index.ts"]!.replace("\nvoid (false && deadFacade());", "")

      await withTempFixture(files, (_root, manifestPath) => assertReachFixture(manifestPath))
    },
    { timeout: SUBPROCESS_HANG_CAP_MS },
  )

  test.concurrent("productionFiles keeps production target subdirectories and prunes only generated roots", async () => {
    await withTempFixture(
      {
        "group/target/transport.ts": "export const transport = 1;\n",
        "dist/index.ts": "export const built = 1;\n",
      },
      (root) => {
        const files = productionFiles(root)
        expect(files).toContain("group/target/transport.ts")
        expect(files).not.toContain("dist/index.ts")
      },
    )
  })

  test.concurrent(
    "report:reach runs cleanly on the real package and tracks inherited interface dispatch",
    async () => {
      const filters = ["group/", "browser/gpu/frame-slot.ts"]
      const ran = await startOwned(
        // The tests take most of the memory, and no expectation here depends on them.
        [process.execPath, "run", "report:reach", "--no-tests", "--json"].concat(filters),
        { cwd: packageRoot, output: "pipe", timeoutMs: SUBPROCESS_HANG_CAP_MS },
      ).result
      expect(ran.exitCode, ran.stderr).toBe(0)
      const report = JSON.parse(ran.stdout) as ReachReport
      expect(report.filters).toEqual(filters)
      expect(report.exportRoots).toContain("index.ts")
      expect(report.workerEntries).toContain("browser/worker/support.ts")
      expect(report.summary.productionFiles).toBeGreaterThan(0)
      expect(report.summary.declarationsChecked).toBeGreaterThan(0)
      expect(report.summary.liveDeclarations).toBeGreaterThan(0)
      expect(
        report.summary.liveDeclarations +
          report.summary.testOnlyDeclarations +
          report.summary.unreferencedDeclarations,
      ).toBe(report.summary.declarationsChecked)
      expect(report.unreferenced.map((item) => item.name)).not.toContain("FrameSlot.onFrameTick")
    },
    { timeout: SUBPROCESS_HANG_CAP_MS },
  )
})

test("eagerFiles follows exactly the imports a module loads before any dynamic import", async () => {
  const leaf = (name: string) => `export const ${name} = 1\nexport type ${name}Type = number\n`
  const files: Record<string, string> = {
    "entry.ts": [
      'import type { typeOnlyType } from "./type-only.js"',
      'import { type inlineTypeType } from "./inline-type.js"',
      'export type { exportTypeType } from "./export-type.js"',
      'import { type mixedType, mixed } from "./mixed.js"',
      'import "./side-effect.js"',
      'export * from "./star.js"',
      'export { named } from "./named.js"',
      'export type ImportType = import("./import-type.js").importTypeType',
      'export const later = () => import("./dynamic.js")',
      `export const worker = () => new Worker(new ${"URL"}("./worker.js", import.meta.url))`,
      "export const used: mixedType = mixed",
      "export type Unused = typeOnlyType | inlineTypeType",
    ].join("\n"),
  }
  for (const name of [
    "type-only",
    "inline-type",
    "export-type",
    "mixed",
    "side-effect",
    "star",
    "named",
    "import-type",
    "dynamic",
    "worker",
  ])
    files[`${name}.ts`] = leaf(name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase()))
  await withTempFixture(files, (root) => {
    const eager = eagerFiles(["entry.ts"], root)
    expect(Array.from(eager.keys()).toSorted()).toEqual([
      "entry.ts",
      "mixed.ts",
      "named.ts",
      "side-effect.ts",
      "star.ts",
    ])
    expect(eager.get("entry.ts")).toBeUndefined()
    expect(eager.get("star.ts")).toBe("entry.ts")
  })
})
