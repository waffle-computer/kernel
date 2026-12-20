import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { CommandCleanupError, startOwned, type OwnedResult } from "../scripts/owned-command.ts"
import {
  cacheEntryDir,
  cacheEntryReady,
  computePthreadCacheKey,
  prepareCachedArtifacts,
  PTHREAD_CACHE_RECEIPT,
  PTHREAD_CACHE_SCHEMA,
  publishCacheEntry,
  resolveCacheRoot,
  type PthreadCacheRecipe,
} from "./pthread-conformance/cache.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const cacheModulePath = resolve(import.meta.dir, "pthread-conformance", "cache.ts")
const programs = ["alpha", "beta"] as const

function sampleRecipe(extraPrograms: readonly string[] = programs): PthreadCacheRecipe {
  return {
    programs: extraPrograms,
    unthreaded: ["alpha"],
    sockets: [],
    unwinding: [],
    cancelPrograms: [],
    maxProcessThreads: 32,
    threadedMaxMemory: 1024 * 1024 * 1024,
    unthreadedMaxMemory: 4 * 1024 * 1024,
    signalLocksSource: "scripts/signal-locks.c",
    signalLocksFlags: [],
  }
}

async function withTempDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "waffle-pthread-cache-"))
  let retain = false
  try {
    await run(dir)
  } catch (error) {
    if (error instanceof CommandCleanupError) {
      retain = true
      console.error(`Cleanup did not finish; retained temp dir: ${dir}`)
    }
    throw error
  } finally {
    if (!retain) rmSync(dir, { recursive: true, force: true })
  }
}

function writeSampleBinaries(dir: string, tag: string): void {
  mkdirSync(dir, { recursive: true })
  for (const program of programs) {
    writeFileSync(join(dir, program), `native-${program}-${tag}`)
    writeFileSync(join(dir, `${program}.wasm`), `wasm-${program}-${tag}`)
  }
}

function sampleKeyOptions(pthreadDir: string, overrides: Record<string, unknown> = {}) {
  return {
    recipe: sampleRecipe(),
    pthreadDir,
    ccVersion: "cc (Test) 13.3.0",
    wasiSdkVersion: "35.0+m\nwasi-libc: 1b72a152edb3\nllvm: 5b10d2d74929",
    ...overrides,
  }
}

test("partial cache publication preserves unrelated sentinel files and tolerates a trailing slash", async () => {
  await withTempDir((dir) => {
    const sourceDir = join(dir, "src")
    const rawCacheRoot = `${join(dir, "cache")}/`
    const cacheRoot = resolveCacheRoot(rawCacheRoot)!
    const sentinel = join(cacheRoot, "unrelated-sentinel.txt")
    const partialArtifact = join(cacheRoot, "alpha")
    writeSampleBinaries(sourceDir, "v1")
    mkdirSync(cacheRoot, { recursive: true })
    writeFileSync(sentinel, "keep-me")
    writeFileSync(partialArtifact, "partial-old-binary")

    const fixtureDir = join(dir, "fixtures")
    mkdirSync(fixtureDir, { recursive: true })
    writeFileSync(join(fixtureDir, "alpha.c"), "int main(void) { return 0; }\n")
    const key = computePthreadCacheKey(sampleKeyOptions(fixtureDir))

    // Pass the trailing-slash path directly into publishCacheEntry as a caller might.
    const published = publishCacheEntry({
      sourceDir,
      cacheRoot: rawCacheRoot,
      cacheKey: key,
      programs,
      signal: new AbortController().signal,
    })

    expect(published).toBe(cacheEntryDir(cacheRoot, key))
    expect(cacheEntryReady(published!, key, programs)).toBe(true)
    expect(readFileSync(sentinel, "utf8")).toBe("keep-me")
    expect(readFileSync(partialArtifact, "utf8")).toBe("partial-old-binary")
    expect(readdirSync(cacheRoot).filter((entry) => entry.startsWith(".staging-"))).toEqual([])
    const receipt = JSON.parse(readFileSync(join(published!, PTHREAD_CACHE_RECEIPT), "utf8"))
    expect(receipt.schema).toBe(PTHREAD_CACHE_SCHEMA)
    expect(receipt.key).toBe(key)
  })
})

interface CoordinatedPublisher {
  readonly id: string
  readonly script: string
  readonly waitsForGo: boolean
}

interface PublisherCoordinator {
  readonly controller: AbortController
  readonly goFile: string
  failure: Error | undefined
}

function recordPublisherFailure(coordinator: PublisherCoordinator, error: Error): void {
  if (coordinator.failure) return
  coordinator.failure = error
  coordinator.controller.abort(error)
}

function launchCoordinatedPublisher(
  spec: CoordinatedPublisher,
  coordinator: PublisherCoordinator,
): Promise<OwnedResult> {
  const command = startOwned([process.execPath, "-e", spec.script], {
    output: "pipe",
    signal: coordinator.controller.signal,
    timeoutMs: CHILD_LIMIT_MS,
  })
  const settled = command.result.then(
    (result) => {
      if (spec.waitsForGo && !existsSync(coordinator.goFile)) {
        recordPublisherFailure(
          coordinator,
          new Error(
            `publisher ${spec.id} exited before readiness (code ${result.exitCode}): ${result.stderr}`,
          ),
        )
      }
      return result
    },
    (error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error))
      recordPublisherFailure(coordinator, failure)
      throw error
    },
  )
  void settled.catch(() => undefined)
  return settled
}

async function waitForPublishersReady(
  readyDir: string,
  expectedReady: number,
  coordinator: PublisherCoordinator,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!coordinator.failure && readdirSync(readyDir).length < expectedReady) {
    if (Date.now() >= deadline) {
      const seen = readdirSync(readyDir).length
      recordPublisherFailure(
        coordinator,
        new Error(`timed out waiting for ${expectedReady} publishers (saw ${seen})`),
      )
      return
    }
    await Bun.sleep(5)
  }
}

function collectPublisherResults(
  outcomes: readonly PromiseSettledResult<OwnedResult>[],
  earlyFailure: Error | undefined,
): OwnedResult[] {
  let cleanupError: CommandCleanupError | undefined
  let firstError: unknown
  let hasError = false
  const results: OwnedResult[] = []
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      results.push(outcome.value)
      continue
    }
    if (outcome.reason instanceof CommandCleanupError) cleanupError ??= outcome.reason
    if (!hasError) {
      hasError = true
      firstError = outcome.reason
    }
  }
  if (cleanupError) throw cleanupError
  if (earlyFailure) throw earlyFailure
  if (hasError) throw firstError
  return results
}

async function runCoordinatedPublishers(
  specs: readonly CoordinatedPublisher[],
  readyDir: string,
  goFile: string,
  readyTimeoutMs = CHILD_LIMIT_MS,
): Promise<OwnedResult[]> {
  const coordinator: PublisherCoordinator = {
    controller: new AbortController(),
    goFile,
    failure: undefined,
  }
  const expectedReady = specs.filter((spec) => spec.waitsForGo).length
  const tracked: Promise<OwnedResult>[] = []
  let outcomes: PromiseSettledResult<OwnedResult>[]
  try {
    for (const spec of specs) tracked.push(launchCoordinatedPublisher(spec, coordinator))
    await waitForPublishersReady(readyDir, expectedReady, coordinator, readyTimeoutMs)
    if (!coordinator.failure) writeFileSync(goFile, "go")
  } catch (error) {
    recordPublisherFailure(coordinator, error instanceof Error ? error : new Error(String(error)))
  } finally {
    outcomes = await Promise.allSettled(tracked)
  }
  return collectPublisherResults(outcomes, coordinator.failure)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

test(
  "competing cold publishers leave the winning immutable entry intact with no leftover staging dirs",
  async () => {
    await withTempDir(async (dir) => {
      const cacheRoot = join(dir, "cache")
      const winnerSrc = join(dir, "winner-src")
      const racerSrc = join(dir, "racer-src")
      writeSampleBinaries(winnerSrc, "winner")
      writeSampleBinaries(racerSrc, "racer")
      const fixtureDir = join(dir, "fixtures")
      mkdirSync(fixtureDir, { recursive: true })
      writeFileSync(join(fixtureDir, "alpha.c"), "int main(void) { return 0; }\n")
      const key = computePthreadCacheKey(sampleKeyOptions(fixtureDir))

      // Pre-publish a winning entry, record its directory and file inodes, then race cold
      // subprocess publishers against both the existing entry and a fresh key simultaneously.
      const winnerEntry = publishCacheEntry({
        sourceDir: winnerSrc,
        cacheRoot,
        cacheKey: key,
        programs,
        signal: new AbortController().signal,
      })!
      const winnerDirIno = statSync(winnerEntry).ino
      const winnerFileIno = statSync(join(winnerEntry, "alpha.wasm")).ino

      const raceKey = computePthreadCacheKey(
        sampleKeyOptions(fixtureDir, { ccVersion: "cc (Test) 13.3.1" }),
      )
      const readyDir = join(dir, "ready")
      const goFile = join(dir, "go")
      mkdirSync(readyDir, { recursive: true })
      const publishScript = (src: string, targetKey: string, id: string, waitForGo: boolean) =>
        [
          'import { existsSync, writeFileSync } from "node:fs";',
          `import { publishCacheEntry } from ${JSON.stringify(cacheModulePath)};`,
          waitForGo
            ? `writeFileSync(${JSON.stringify(join(readyDir, id))}, "1"); while (!existsSync(${JSON.stringify(goFile)})) await Bun.sleep(5);`
            : "",
          `const published = publishCacheEntry({`,
          `  sourceDir: ${JSON.stringify(src)},`,
          `  cacheRoot: ${JSON.stringify(cacheRoot)},`,
          `  cacheKey: ${JSON.stringify(targetKey)},`,
          `  programs: ${JSON.stringify(programs)},`,
          `  signal: new AbortController().signal,`,
          `});`,
          `console.log(published);`,
        ].join("\n")

      const results = await runCoordinatedPublishers(
        [
          {
            id: "existing",
            script: publishScript(racerSrc, key, "existing", false),
            waitsForGo: false,
          },
          { id: "r0", script: publishScript(winnerSrc, raceKey, "r0", true), waitsForGo: true },
          { id: "r1", script: publishScript(racerSrc, raceKey, "r1", true), waitsForGo: true },
          { id: "r2", script: publishScript(winnerSrc, raceKey, "r2", true), waitsForGo: true },
          { id: "r3", script: publishScript(racerSrc, raceKey, "r3", true), waitsForGo: true },
        ],
        readyDir,
        goFile,
      )

      for (const ran of results) {
        expect(ran.stopped).toBe(false)
        expect(ran.exitCode, ran.stderr).toBe(0)
      }
      // Winning pre-published entry was neither deleted nor replaced.
      expect(statSync(winnerEntry).ino).toBe(winnerDirIno)
      expect(statSync(join(winnerEntry, "alpha.wasm")).ino).toBe(winnerFileIno)
      expect(readFileSync(join(winnerEntry, "alpha.wasm"), "utf8")).toBe("wasm-alpha-winner")

      // Competing unseeded cold writers produced one valid immutable entry and cleaned up stages.
      const raceEntry = cacheEntryDir(cacheRoot, raceKey)
      expect(cacheEntryReady(raceEntry, raceKey, programs)).toBe(true)
      const raceContent = readFileSync(join(raceEntry, "alpha.wasm"), "utf8")
      expect(["wasm-alpha-winner", "wasm-alpha-racer"]).toContain(raceContent)
      expect(readdirSync(cacheRoot).filter((entry) => entry.startsWith(".staging-"))).toEqual([])
    })
  },
  testCap(3, CHILD_LIMIT_MS),
)

test(
  "a publisher exiting before readiness cancels and drains siblings before temp cleanup",
  async () => {
    await withTempDir(async (dir) => {
      const readyDir = join(dir, "ready")
      const goFile = join(dir, "go")
      const pidFileA = join(dir, "sib-a.pid")
      const pidFileB = join(dir, "sib-b.pid")
      mkdirSync(readyDir, { recursive: true })
      const waitingSibling = (id: string, pidFile: string) =>
        [
          'import { existsSync, writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          `writeFileSync(${JSON.stringify(join(readyDir, id))}, "1");`,
          `while (!existsSync(${JSON.stringify(goFile)})) await Bun.sleep(5);`,
        ].join("\n")
      const earlyExit = [
        'import { existsSync } from "node:fs";',
        `while (!existsSync(${JSON.stringify(pidFileA)}) || !existsSync(${JSON.stringify(pidFileB)})) await Bun.sleep(5);`,
        'console.error("publisher crashed before ready");',
        "process.exit(2);",
      ].join("\n")

      const run = runCoordinatedPublishers(
        [
          { id: "sib-a", script: waitingSibling("sib-a", pidFileA), waitsForGo: true },
          { id: "sib-b", script: waitingSibling("sib-b", pidFileB), waitsForGo: true },
          { id: "crashed", script: earlyExit, waitsForGo: true },
        ],
        readyDir,
        goFile,
      )

      await expect(run).rejects.toThrow("publisher crashed exited before readiness (code 2)")
      expect(existsSync(goFile)).toBe(false)
      expect(pidAlive(Number(readFileSync(pidFileA, "utf8")))).toBe(false)
      expect(pidAlive(Number(readFileSync(pidFileB, "utf8")))).toBe(false)
    })
  },
  testCap(2, CHILD_LIMIT_MS),
)

test("withTempDir preserves scratch on CommandCleanupError and removes it on ordinary failures", async () => {
  let retainedDir = ""
  const cleanupError = new CommandCleanupError("unretired cache test process")
  await expect(
    withTempDir((dir) => {
      retainedDir = dir
      writeFileSync(join(dir, "marker.txt"), "keep")
      throw cleanupError
    }),
  ).rejects.toBe(cleanupError)
  expect(existsSync(retainedDir)).toBe(true)
  expect(readFileSync(join(retainedDir, "marker.txt"), "utf8")).toBe("keep")
  rmSync(retainedDir, { recursive: true, force: true })

  let removedDir = ""
  await expect(
    withTempDir((dir) => {
      removedDir = dir
      writeFileSync(join(dir, "marker.txt"), "delete")
      throw new Error("ordinary early failure")
    }),
  ).rejects.toThrow("ordinary early failure")
  expect(existsSync(removedDir)).toBe(false)
})

interface SamePathBuildState {
  readonly rootDir: string
  readonly cacheRoot: string
  readonly fixtureDir: string
  compiles: number
  verifications: number
}

async function runSamePathBuild(
  state: SamePathBuildState,
  tag: string,
  overrides: Record<string, unknown> = {},
) {
  const scratchDir = mkdtempSync(join(state.rootDir, "scratch-"))
  const key = computePthreadCacheKey(sampleKeyOptions(state.fixtureDir, overrides))
  let observedWasm = ""
  const result = await prepareCachedArtifacts({
    scratchDir,
    cacheRoot: state.cacheRoot,
    cacheKey: key,
    programs,
    signal: new AbortController().signal,
    compile: async (outputDir) => {
      state.compiles += 1
      writeSampleBinaries(outputDir, tag)
    },
    verify: async (binaryDir) => {
      state.verifications += 1
      observedWasm = readFileSync(join(binaryDir, "alpha.wasm"), "utf8")
    },
  })
  rmSync(scratchDir, { recursive: true, force: true })
  return { ...result, key, observedWasm }
}

test("same-path cache reuse hits on identical inputs and rebuilds when any input changes", async () => {
  await withTempDir(async (dir) => {
    const cacheRoot = join(dir, "shared-cache")
    const fixtureDir = join(dir, "fixtures")
    mkdirSync(join(fixtureDir, "vendor", "open-posix"), { recursive: true })
    const cSource = join(fixtureDir, "alpha.c")
    const vendorHeader = join(fixtureDir, "vendor", "open-posix", "posixtest.h")
    writeFileSync(cSource, "int main(void) { return 0; }\n")
    writeFileSync(vendorHeader, "#define PASS 0\n")

    const state: SamePathBuildState = {
      rootDir: dir,
      cacheRoot,
      fixtureDir,
      compiles: 0,
      verifications: 0,
    }

    // 1. Cold build populates cache entry for key1.
    const first = await runSamePathBuild(state, "rev1")
    expect(first.hit).toBe(false)
    expect(first.observedWasm).toBe("wasm-alpha-rev1")
    expect(state.compiles).toBe(1)
    expect(state.verifications).toBe(1)

    // 2. Identical inputs at the same cache path hit without recompiling, while still verifying.
    const second = await runSamePathBuild(state, "should-not-compile")
    expect(second.hit).toBe(true)
    expect(second.key).toBe(first.key)
    expect(second.observedWasm).toBe("wasm-alpha-rev1")
    expect(state.compiles).toBe(1)
    expect(state.verifications).toBe(2)

    // 3. Editing a C fixture at the same cache path invalidates the key and forces a rebuild.
    writeFileSync(cSource, "int main(void) { return 1; }\n")
    const afterEdit = await runSamePathBuild(state, "rev2")
    expect(afterEdit.hit).toBe(false)
    expect(afterEdit.key).not.toBe(first.key)
    expect(afterEdit.observedWasm).toBe("wasm-alpha-rev2")
    expect(state.compiles).toBe(2)
    expect(state.verifications).toBe(3)
    // Prior immutable entry stays intact for any concurrent reader on the old key.
    expect(existsSync(cacheEntryDir(cacheRoot, first.key))).toBe(true)

    // 4. Editing a nested header or bumping SDK / compiler / sysroot identity also changes the key.
    const keyBeforeHeader = computePthreadCacheKey(sampleKeyOptions(fixtureDir))
    writeFileSync(vendorHeader, "#define PASS 1\n")
    const keyAfterHeader = computePthreadCacheKey(sampleKeyOptions(fixtureDir))
    expect(keyAfterHeader).not.toBe(keyBeforeHeader)

    const keyAfterSdkBump = computePthreadCacheKey(
      sampleKeyOptions(fixtureDir, {
        wasiSdkVersion: "36.0+m\nwasi-libc: deadbeef1234\nllvm: 000000000000",
      }),
    )
    expect(keyAfterSdkBump).not.toBe(keyAfterHeader)

    const keyAfterLibcBump = computePthreadCacheKey(
      sampleKeyOptions(fixtureDir, { libcSourceSha256: "f".repeat(64) }),
    )
    expect(keyAfterLibcBump).not.toBe(keyAfterHeader)

    // 5. Corrupting a cached binary invalidates cacheEntryReady and forces a rebuild without deleting the entry.
    const latestEntry = cacheEntryDir(cacheRoot, afterEdit.key)
    expect(cacheEntryReady(latestEntry, afterEdit.key, programs)).toBe(true)
    writeFileSync(join(latestEntry, "alpha.wasm"), "tampered")
    expect(cacheEntryReady(latestEntry, afterEdit.key, programs)).toBe(false)
    // Restore header so the build targets the tampered key and must rebuild instead of reusing it.
    writeFileSync(vendorHeader, "#define PASS 0\n")
    const afterTamper = await runSamePathBuild(state, "rev3")
    expect(afterTamper.hit).toBe(false)
    expect(afterTamper.key).toBe(afterEdit.key)
    expect(afterTamper.observedWasm).toBe("wasm-alpha-rev3")
    expect(state.compiles).toBe(3)
    expect(state.verifications).toBe(4)
    expect(readFileSync(join(latestEntry, "alpha.wasm"), "utf8")).toBe("tampered")
    expect(readdirSync(cacheRoot).filter((entry) => entry.startsWith(".staging-"))).toEqual([])
  })
})
