import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ProcessExitKind } from "../../proc/types.ts"
import { CommandCleanupError } from "../../scripts/owned-command.ts"
import { runLibcGuestFixture } from "../../tests/libc-guest-runner.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"

const selfPath = fileURLToPath(import.meta.url)
const RUN_FIXTURE_FLAG = "--run-fixture"
const threaded = "wasm32-wasip1-threads"
const plain = "wasm32-wasip1"

/** A pthread C fixture: built natively and as a Waffle command, both print `<name>.expected`. */
interface ThreadFixture {
  readonly name: string
  readonly alsoPlain?: boolean
  /** Where the runtime registers the guest; a guest that spawns itself finds it by `argv[0]`. */
  readonly programPath: string
  /** The sysroot's Waffle objects the guest links. */
  readonly objects: readonly string[]
  readonly memoryFlags: readonly string[]
}

const fixtures: readonly ThreadFixture[] = [
  // The pthread probe uses the same Waffle startup and shared-memory contract as threads-c.
  {
    name: "libc-proc-threads",
    programPath: "/bin/proc-threads",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--initial-memory=1114112", "-Wl,--max-memory=1073741824"],
  },
  // Each thread's own mask across nested pthread creation and posix_spawn.
  {
    name: "thread-signal-mask",
    programPath: "/bin/thread-signal-mask",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // Signals sent to one thread: handlers, interrupted waits, masks, sigpending, default actions.
  // Its waits include Unix sockets and flock.
  {
    name: "thread-kill-signals",
    programPath: "/bin/thread-kill-signals",
    objects: ["waffle-process.o", "waffle-sockets.o", "waffle-locks.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // Every thread sees a pipe, FIFO or terminal end closed once close or dup2 returns.
  {
    name: "close-visibility",
    programPath: "/bin/close-visibility",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // A pipe read goes on across writes, with one reader, two threads or two processes.
  {
    name: "pipe-reads",
    programPath: "/bin/pipe-reads",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // An EPOLLET reader that waits again after a short read gets every byte of a pipe and a FIFO.
  {
    name: "pipe-short-reads",
    programPath: "/bin/pipe-short-reads",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // FIONREAD on both ends of pipes, FIFOs and terminals, asked by two threads and a child.
  {
    name: "pipe-unread-bytes",
    programPath: "/bin/pipe-unread-bytes",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // ppoll and pselect under a temporary mask on a secondary thread, and pthread_cancel in them.
  {
    name: "libc-ppoll-threads",
    programPath: "/bin/ppoll-threads",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  // Events of an EPOLLET watch on both sides of a terminal, with a blocked writer and without.
  {
    name: "tty-edge-events",
    programPath: "/bin/tty-edge-events",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
  {
    name: "libc-device",
    programPath: "/bin/device",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
    alsoPlain: true,
  },
]

const guests = fixtures.flatMap((fixture) => {
  const targets = fixture.alsoPlain ? [plain, threaded] : [threaded]
  return targets.map((target) => ({
    fixture,
    target,
    file: target === plain ? `${fixture.name}-plain.wasm` : `${fixture.name}.wasm`,
  }))
})

const native = fixtures.map(({ name }) => name)
export const threadFixtures = {
  native,
  files: guests.map(({ file }) => file).concat(native.map((name) => `${name}-native`)),
}

export async function buildThreadFixtures(options: {
  readonly sysroot: string
  readonly repo: string
  readonly root: string
  readonly sdk: string
  readonly signal: AbortSignal
  readonly run: (command: string[]) => Promise<void>
}): Promise<void> {
  const { repo, root, sdk, signal, run } = options
  const threads = developmentSysroot(threaded) ?? (await pinnedFixtureSysroot(threaded, signal))
  for (const { fixture, target, file } of guests) {
    const sysroot = target === threaded ? threads.path : options.sysroot
    const flags =
      target === threaded ? ["-pthread", "-Wl,--import-memory", "-Wl,--shared-memory"] : []
    await run(
      [
        join(sdk, "bin/clang"),
        `--target=${target}`,
        `--sysroot=${sysroot}`,
        "--no-wasm-opt",
        "-O2",
        "-Wall",
        "-Werror",
        join(repo, `tests/fixtures/${fixture.name}.c`),
      ].concat(
        flags,
        fixture.objects.map((object) => join(sysroot, "lib", target, object)),
        fixture.memoryFlags,
        ["-o", join(root, file)],
      ),
    )
  }
  for (const fixture of fixtures) {
    const source = join(repo, `tests/fixtures/${fixture.name}.c`)
    await run([
      process.env.CC ?? "cc",
      "-O2",
      "-pthread",
      "-Wall",
      "-Werror",
      source,
      "-o",
      join(root, `${fixture.name}-native`),
    ])
  }
}

async function runSingleThreadFixture(
  repo: string,
  built: string,
  entry: (typeof guests)[number],
): Promise<void> {
  const decoder = new TextDecoder()
  const result = await runLibcGuestFixture(built, entry.file, entry.fixture.programPath)
  const expected = readFileSync(join(repo, `tests/fixtures/${entry.fixture.name}.expected`), "utf8")
  assert.equal(decoder.decode(result.stderr.bytes), "", entry.file)
  assert.equal(decoder.decode(result.stdout.bytes), expected, entry.file)
  assert.equal(result.exit?.kind, ProcessExitKind.EXITED, entry.file)
  assert.equal(result.exit?.code, 0, entry.file)
}

/** Run each threaded guest in an owned Bun subprocess so every runtime owns its own page. */
export async function runThreadFixtures(options: {
  readonly repo: string
  readonly built: string
  readonly run: (command: string[]) => Promise<void>
  readonly signal?: AbortSignal
  readonly concurrency?: number
}): Promise<void> {
  const { repo, built, run, signal, concurrency = 4 } = options
  let next = 0
  let failed = false
  let firstError: unknown
  let cleanupError: CommandCleanupError | undefined
  const limit = Math.max(1, Math.min(concurrency, guests.length))
  const worker = async (): Promise<void> => {
    while (!failed && !signal?.aborted && next < guests.length) {
      const entry = guests[next++]
      if (!entry) return
      try {
        await run([process.execPath, selfPath, RUN_FIXTURE_FLAG, repo, built, entry.file])
      } catch (error) {
        if (error instanceof CommandCleanupError) cleanupError ??= error
        if (!failed) {
          failed = true
          firstError = error
        }
        throw error
      }
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: limit }, () => worker()))
  for (const outcome of settled) {
    if (outcome.status === "rejected" && outcome.reason instanceof CommandCleanupError)
      cleanupError ??= outcome.reason
  }
  if (cleanupError) throw cleanupError
  if (failed) throw firstError
  signal?.throwIfAborted()
}

async function runCli(): Promise<void> {
  const [flag, repo, built, file] = process.argv.slice(2)
  if (flag !== RUN_FIXTURE_FLAG || !repo || !built || !file)
    throw new Error(`usage: bun threads.ts ${RUN_FIXTURE_FLAG} <repo> <built> <file>`)
  const entry = guests.find((guest) => guest.file === file)
  if (!entry) throw new Error(`Unknown thread fixture: ${file}`)
  await runSingleThreadFixture(repo, built, entry)
}

if (import.meta.main) await runCli()
