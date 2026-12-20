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
import { startOwned } from "../scripts/owned-command.ts"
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
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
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

      // Pre-publish a winning entry, record its directory and file inodes, then race two cold
      // subprocess publishers against the same root and key simultaneously.
      const winnerEntry = publishCacheEntry({
        sourceDir: winnerSrc,
        cacheRoot,
        cacheKey: key,
        programs,
        signal: new AbortController().signal,
      })!
      const winnerDirIno = statSync(winnerEntry).ino
      const winnerFileIno = statSync(join(winnerEntry, "alpha.wasm")).ino

      // Also test competing unseeded cold publishers synchronized at a start gate racing on a fresh key.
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

      const spawnPublisher = (src: string, targetKey: string, id: string, waitForGo: boolean) =>
        startOwned([process.execPath, "-e", publishScript(src, targetKey, id, waitForGo)], {
          output: "pipe",
          timeoutMs: CHILD_LIMIT_MS,
        }).result

      const existingRace = spawnPublisher(racerSrc, key, "existing", false)
      const coldRacers = [
        spawnPublisher(winnerSrc, raceKey, "r0", true),
        spawnPublisher(racerSrc, raceKey, "r1", true),
        spawnPublisher(winnerSrc, raceKey, "r2", true),
        spawnPublisher(racerSrc, raceKey, "r3", true),
      ]
      while (readdirSync(readyDir).length < coldRacers.length) await Bun.sleep(5)
      writeFileSync(goFile, "go")

      const results = await Promise.all([existingRace].concat(coldRacers))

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

test("same-path cache reuse hits on identical inputs and rebuilds when any input changes", async () => {
  await withTempDir(async (dir) => {
    const cacheRoot = join(dir, "shared-cache")
    const fixtureDir = join(dir, "fixtures")
    mkdirSync(join(fixtureDir, "vendor", "open-posix"), { recursive: true })
    const cSource = join(fixtureDir, "alpha.c")
    const vendorHeader = join(fixtureDir, "vendor", "open-posix", "posixtest.h")
    writeFileSync(cSource, "int main(void) { return 0; }\n")
    writeFileSync(vendorHeader, "#define PASS 0\n")

    let compiles = 0
    let verifications = 0
    const runBuild = async (tag: string, overrides: Record<string, unknown> = {}) => {
      const scratchDir = mkdtempSync(join(dir, "scratch-"))
      const key = computePthreadCacheKey(sampleKeyOptions(fixtureDir, overrides))
      let observedWasm = ""
      const result = await prepareCachedArtifacts({
        scratchDir,
        cacheRoot,
        cacheKey: key,
        programs,
        signal: new AbortController().signal,
        compile: async (outputDir) => {
          compiles += 1
          writeSampleBinaries(outputDir, tag)
        },
        verify: async (binaryDir) => {
          verifications += 1
          observedWasm = readFileSync(join(binaryDir, "alpha.wasm"), "utf8")
        },
      })
      rmSync(scratchDir, { recursive: true, force: true })
      return { ...result, key, observedWasm }
    }

    // 1. Cold build populates cache entry for key1.
    const first = await runBuild("rev1")
    expect(first.hit).toBe(false)
    expect(first.observedWasm).toBe("wasm-alpha-rev1")
    expect(compiles).toBe(1)
    expect(verifications).toBe(1)

    // 2. Identical inputs at the same cache path hit without recompiling, while still verifying.
    const second = await runBuild("should-not-compile")
    expect(second.hit).toBe(true)
    expect(second.key).toBe(first.key)
    expect(second.observedWasm).toBe("wasm-alpha-rev1")
    expect(compiles).toBe(1)
    expect(verifications).toBe(2)

    // 3. Editing a C fixture at the same cache path invalidates the key and forces a rebuild.
    writeFileSync(cSource, "int main(void) { return 1; }\n")
    const afterEdit = await runBuild("rev2")
    expect(afterEdit.hit).toBe(false)
    expect(afterEdit.key).not.toBe(first.key)
    expect(afterEdit.observedWasm).toBe("wasm-alpha-rev2")
    expect(compiles).toBe(2)
    expect(verifications).toBe(3)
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
    const afterTamper = await runBuild("rev3")
    expect(afterTamper.hit).toBe(false)
    expect(afterTamper.key).toBe(afterEdit.key)
    expect(afterTamper.observedWasm).toBe("wasm-alpha-rev3")
    expect(compiles).toBe(3)
    expect(verifications).toBe(4)
    expect(readFileSync(join(latestEntry, "alpha.wasm"), "utf8")).toBe("tampered")
    expect(readdirSync(cacheRoot).filter((entry) => entry.startsWith(".staging-"))).toEqual([])
  })
})
