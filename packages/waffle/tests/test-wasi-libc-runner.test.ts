import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { CommandCleanupError, startOwned } from "../scripts/owned-command.ts"
import { forkVerification } from "../tooling/libc/continuation.ts"
import { cachedFixtureFiles } from "../tooling/libc/fixtures.ts"
import {
  LIBC_HOST_TEST_GROUPS,
  LibcTaskLane,
  libcConcurrency,
  runResourceBounded,
  type ScheduledLibcTask,
} from "../tooling/libc/schedule.ts"
import { threadFixtures, threadFixtureTasks } from "../tooling/libc/threads.ts"
import { publishFixtureCacheStaged, runBounded, runLibcPhases } from "../tooling/test-wasi-libc.ts"
import { FORK_CONTROLS, forkArtifactBatches, forkVerifiedArtifacts } from "./fork-libc-tooling.ts"

const libcRunnerModule = resolve(import.meta.dir, "../tooling/test-wasi-libc.ts")

test("fork batches cover each artifact and the controls exactly once", () => {
  const batches = forkArtifactBatches()
  expect(batches.filter((batch) => batch === FORK_CONTROLS)).toHaveLength(1)
  const groups = batches.filter((batch) => batch !== FORK_CONTROLS)
  expect(groups.every((files) => files.length > 0 && files.length <= 5)).toBe(true)
  const files = groups.flat()
  expect(forkVerifiedArtifacts).toEqual(files)
  expect(new Set(files).size).toBe(forkVerifiedArtifacts.length)
})

test("libc driver names missing tools before starting a fixture build", async () => {
  const root = await mkdtemp(join(tmpdir(), "waffle-libc-discovery-"))
  try {
    const bin = join(root, "bin")
    mkdirSync(bin)
    const env = {
      PATH: bin,
      WASI_LIBC_SCRATCH_ROOT: root,
      WAFFLE_DEV_SYSROOT: join(root, "absent"),
    }
    const failure = async (overrides: NodeJS.ProcessEnv) => {
      const result = await startOwned([process.execPath, libcRunnerModule], {
        env: { ...env, ...overrides },
        output: "pipe",
        timeoutMs: 30_000,
      }).result
      expect(result.stopped).toBe(false)
      expect(result.exitCode).not.toBe(0)
      return result.stderr
    }
    expect(await failure({})).toContain("WASI_SDK_PATH")
    writeFileSync(join(root, "VERSION"), "35.0+m\nwasi-libc: 1b72a152edb3\nllvm: 5b10d2d74929\n")
    writeFileSync(join(bin, "clang"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    expect(await failure({})).toContain("WASMTIME")
    expect(
      await failure({ WASMTIME: process.execPath, WASM_OPT: join(root, "missing") }),
    ).toContain("WASM_OPT")
    expect(new Set(readdirSync(root))).toEqual(new Set(["VERSION", "bin"]))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)

async function captureRejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work
    return undefined
  } catch (error) {
    return error
  }
}

test("runLibcPhases rejects on abort at the setup-to-verification boundary without publishing cache", async () => {
  const controller = new AbortController()
  const reason = new Error("SIGTERM during setup")
  let verified = false
  let published = false

  const caught = await captureRejection(
    runLibcPhases({
      signal: controller.signal,
      setup: async () => {
        controller.abort(reason)
      },
      verify: async () => {
        verified = true
      },
      publishCache: async () => {
        published = true
      },
    }),
  )

  expect(caught).toBe(reason)
  expect(verified).toBe(false)
  expect(published).toBe(false)
})

// The kernel queues the signal; the runtime runs the JS handler on a later event-loop turn whose
// distance from process.kill is unbounded under load. The child therefore waits for the handler's
// abort before returning from the copy, so the test asserts the outcome of an observed SIGTERM
// instead of racing the handler against the publish rename.
test("publishFixtureCacheStaged observes real SIGTERM during staged copies and leaves no published or staging cache", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-libc-publish-sigterm-"))
  const sourceDir = join(scratch, "src")
  const cacheDir = join(scratch, "published-cache")
  try {
    const script = [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { copyFile } from "node:fs/promises";',
      'import { join } from "node:path";',
      `import { publishFixtureCacheStaged, runLibcPhases } from ${JSON.stringify(libcRunnerModule)};`,
      `mkdirSync(${JSON.stringify(sourceDir)}, { recursive: true });`,
      `writeFileSync(join(${JSON.stringify(sourceDir)}, "a.wasm"), "a");`,
      `writeFileSync(join(${JSON.stringify(sourceDir)}, "b.wasm"), "b");`,
      "const controller = new AbortController();",
      'const interrupt = () => controller.abort(new Error("SIGTERM during publish"));',
      'process.on("SIGTERM", interrupt);',
      "try {",
      "  await runLibcPhases({",
      "    signal: controller.signal,",
      "    setup: async () => {},",
      "    verify: async () => {},",
      "    publishCache: () => publishFixtureCacheStaged({",
      `      sourceDir: ${JSON.stringify(sourceDir)},`,
      `      cacheDir: ${JSON.stringify(cacheDir)},`,
      '      files: ["a.wasm", "b.wasm"],',
      "      signal: controller.signal,",
      "      copyEntry: async (src, dst) => {",
      "        await copyFile(src, dst);",
      '        if (!src.endsWith("b.wasm")) return;',
      "        const delivered = new Promise((resolveAbort) => {",
      '          controller.signal.addEventListener("abort", resolveAbort, { once: true });',
      "        });",
      '        process.kill(process.pid, "SIGTERM");',
      "        await delivered;",
      "      },",
      "    }),",
      "  });",
      "} finally {",
      '  process.removeListener("SIGTERM", interrupt);',
      "}",
    ].join("\n")

    const ran = await startOwned([process.execPath, "-e", script], {
      output: "pipe",
      timeoutMs: 15_000,
    }).result

    expect(ran.exitCode).not.toBe(0)
    expect(existsSync(cacheDir)).toBe(false)
    expect(readdirSync(scratch).some((name) => name.includes(".staging."))).toBe(false)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("publishFixtureCacheStaged commits atomically on clean completion, nested bundles included", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-libc-publish-ok-"))
  const cacheDir = join(scratch, "cache")
  try {
    writeFileSync(join(scratch, "fixture.wasm"), "payload")
    mkdirSync(join(scratch, "bundle"))
    writeFileSync(join(scratch, "bundle/receipt.json"), "{}")
    const controller = new AbortController()
    await publishFixtureCacheStaged({
      sourceDir: scratch,
      cacheDir,
      files: ["fixture.wasm", "bundle/receipt.json"],
      signal: controller.signal,
      copyEntry: copyFile,
    })
    expect(existsSync(join(cacheDir, "fixture.wasm"))).toBe(true)
    expect(existsSync(join(cacheDir, "bundle/receipt.json"))).toBe(true)
    expect(readdirSync(scratch).some((name) => name.includes(".staging."))).toBe(false)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("runBounded drains started work, skips queued tasks, and rejects on abort without task throws", async () => {
  const controller = new AbortController()
  const reason = new Error("aborted mid-pool")
  let queuedRan = false
  let drained = false

  const caught = await captureRejection(
    runBounded(
      [
        async () => {
          controller.abort(reason)
          await Bun.sleep(20)
          drained = true
        },
        async () => {
          queuedRan = true
        },
      ],
      1,
      controller.signal,
      () => {},
    ),
  )

  expect(caught).toBe(reason)
  expect(drained).toBe(true)
  expect(queuedRan).toBe(false)
})

test("runBounded rethrows CommandCleanupError ahead of ordinary task failures", async () => {
  const controller = new AbortController()
  const cleanupError = new CommandCleanupError("unretired sibling")

  const caught = await captureRejection(
    runBounded(
      [
        async () => {
          throw new Error("ordinary failure")
        },
        async () => {
          await Bun.sleep(10)
          throw cleanupError
        },
      ],
      2,
      controller.signal,
      () => controller.abort(),
    ),
  )

  expect(caught).toBe(cleanupError)
})

test("the libc cache includes only raw continuation links", () => {
  expect(cachedFixtureFiles().filter((file) => file.startsWith("continuation"))).toEqual([
    "continuation-fork.wasm",
    "continuation-fork-fixed.wasm",
    "continuation-fork-native",
    "continuation-threaded.wasm",
    "continuation-threaded-native",
    "continuation-semaphores.wasm",
    "continuation-semaphores-native",
  ])
})

test("Bun and all fork browser engines share fresh continuation fixtures", async () => {
  const commands: string[][] = []
  const fork = forkVerification(
    {
      fixtures: "/raw",
      async run(command, env) {
        expect(env?.WAFFLE_LIBC_FIXTURES).toBe("/raw")
        expect(env?.WAFFLE_CONTINUATION_FIXTURES).toBe("/scratch/prepared")
        expect(env?.WASI_LIBC_SCRATCH_ROOT).toBe("/scratch")
        commands.push(command)
      },
    },
    "/scratch",
    "/scratch/prepared",
  )
  await fork.host()
  await fork.browsers()
  expect(commands).toEqual([
    [
      "bun",
      "test",
      "./tests/continuation-fork.test.ts",
      "./tests/continuation-launch.test.ts",
      "./tests/continuation-release.test.ts",
    ],
    ["bun", "tests/fork-libc-browser-runner.ts", "chromium", "firefox", "webkit"],
  ])
})

test("libcConcurrency bounds 4-vCPU runners and scales cleanly on wider hosts", () => {
  expect(libcConcurrency(1)).toEqual({ build: 1, total: 1, browsers: 1, heavyHost: 1 })
  expect(libcConcurrency(2)).toEqual({ build: 2, total: 2, browsers: 1, heavyHost: 1 })
  expect(libcConcurrency(4)).toEqual({ build: 4, total: 4, browsers: 2, heavyHost: 2 })
  expect(libcConcurrency(8)).toEqual({ build: 6, total: 5, browsers: 2, heavyHost: 3 })
  expect(libcConcurrency(16)).toEqual({ build: 6, total: 7, browsers: 3, heavyHost: 4 })
})

test("runResourceBounded caps browser and heavy-host lanes while letting cpu-host fill idle slots", async () => {
  const active = { browser: 0, heavy: 0, cpu: 0, total: 0 }
  const peak = { browser: 0, heavy: 0, cpu: 0, total: 0 }
  const makeGate = (key: "browser" | "heavy" | "cpu") => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    return {
      started: started.promise,
      release: () => release.resolve(),
      run: async () => {
        active[key] += 1
        active.total += 1
        peak[key] = Math.max(peak[key], active[key])
        peak.total = Math.max(peak.total, active.total)
        started.resolve()
        await release.promise
        active[key] -= 1
        active.total -= 1
      },
    }
  }
  const browsers = [makeGate("browser"), makeGate("browser"), makeGate("browser")] as const
  const heavy = [makeGate("heavy"), makeGate("heavy")] as const
  const cpu = [makeGate("cpu"), makeGate("cpu"), makeGate("cpu"), makeGate("cpu")] as const
  const tasks: ScheduledLibcTask[] = browsers
    .map((gate): ScheduledLibcTask => ({ lane: LibcTaskLane.Browser, run: gate.run }))
    .concat(
      heavy.map((gate): ScheduledLibcTask => ({ lane: LibcTaskLane.HeavyHost, run: gate.run })),
      cpu.map((gate): ScheduledLibcTask => ({ lane: LibcTaskLane.CpuHost, run: gate.run })),
    )
  const controller = new AbortController()
  const finished = runResourceBounded(
    tasks,
    { total: 4, browsers: 2, heavyHost: 2 },
    controller.signal,
    () => controller.abort(),
  )
  await Promise.all([browsers[0].started, browsers[1].started, heavy[0].started, heavy[1].started])
  expect(active).toEqual({ browser: 2, heavy: 2, cpu: 0, total: 4 })

  heavy[0].release()
  heavy[1].release()
  await Promise.all([cpu[0].started, cpu[1].started])
  expect(active).toEqual({ browser: 2, heavy: 0, cpu: 2, total: 4 })

  browsers[0].release()
  browsers[1].release()
  await Promise.all([browsers[2].started, cpu[2].started])
  expect(active).toEqual({ browser: 1, heavy: 0, cpu: 3, total: 4 })

  browsers[2].release()
  await cpu[3].started
  expect(active).toEqual({ browser: 0, heavy: 0, cpu: 4, total: 4 })

  for (const gate of cpu) gate.release()
  await finished
  expect(peak).toEqual({ browser: 2, heavy: 2, cpu: 4, total: 4 })

  const failController = new AbortController()
  const cleanupError = new CommandCleanupError("unretired scheduled sibling")
  const siblingStarted = Promise.withResolvers<void>()
  const siblingRelease = Promise.withResolvers<void>()
  let queuedRan = false
  let drained = false
  const failWork = runResourceBounded(
    [
      {
        lane: LibcTaskLane.Browser,
        run: async () => {
          await siblingStarted.promise
          throw new Error("ordinary browser failure")
        },
      },
      {
        lane: LibcTaskLane.HeavyHost,
        run: async () => {
          siblingStarted.resolve()
          await siblingRelease.promise
          drained = true
          throw cleanupError
        },
      },
      {
        lane: LibcTaskLane.CpuHost,
        run: async () => {
          queuedRan = true
        },
      },
    ],
    { total: 2, browsers: 1, heavyHost: 1 },
    failController.signal,
    () => {
      failController.abort()
      siblingRelease.resolve()
    },
  )
  expect(await captureRejection(failWork)).toBe(cleanupError)
  expect(drained).toBe(true)
  expect(queuedRan).toBe(false)

  const abortController = new AbortController()
  const abortReason = new Error("aborted scheduled pool")
  let abortDrained = false
  let abortQueuedRan = false
  const abortCaught = await captureRejection(
    runResourceBounded(
      [
        {
          lane: LibcTaskLane.CpuHost,
          run: async () => {
            abortController.abort(abortReason)
            await Promise.resolve()
            abortDrained = true
          },
        },
        {
          lane: LibcTaskLane.CpuHost,
          run: async () => {
            abortQueuedRan = true
          },
        },
      ],
      { total: 1, browsers: 1, heavyHost: 1 },
      abortController.signal,
      () => {},
    ),
  )
  expect(abortCaught).toBe(abortReason)
  expect(abortDrained).toBe(true)
  expect(abortQueuedRan).toBe(false)
})

test("LIBC_HOST_TEST_GROUPS partitions all 19 libc Bun suites without duplicates", () => {
  const flat = LIBC_HOST_TEST_GROUPS.flat()
  expect(flat).toHaveLength(19)
  expect(new Set(flat).size).toBe(19)
  expect(flat).toContain("./tests/signal-libc.test.ts")
  expect(flat).toContain("./tests/wasi-libc.test.ts")
  expect(flat).toContain("./tests/fork-libc.test.ts")
})

test("threadFixtureTasks builds one isolated subprocess command per threaded guest", async () => {
  const seen: string[] = []
  const tasks = threadFixtureTasks({
    repo: "/repo",
    built: "/built",
    async run(command) {
      expect(command[2]).toBe("--run-fixture")
      expect(command[3]).toBe("/repo")
      expect(command[4]).toBe("/built")
      seen.push(command[5]!)
    },
  })
  const controller = new AbortController()
  await runResourceBounded(
    tasks.map((run) => ({ lane: LibcTaskLane.CpuHost, run })),
    { total: 3, browsers: 1, heavyHost: 1 },
    controller.signal,
    () => controller.abort(),
  )
  const expectedGuests = threadFixtures.files.filter((file) => file.endsWith(".wasm"))
  expect(seen.toSorted()).toEqual(expectedGuests.toSorted())
})
