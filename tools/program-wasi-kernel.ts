// Runs one command on Waffle's own kernel: `createRuntime` with `nodeWorkers()`, under Node or
// Bun, and one Linux host directory. The command runner sends here every guest the stock Preview 1 host
// cannot run, which is any guest that imports its memory (`wasm32-wasip1-threads`, and
// shared-memory `wasm32-wasip1` builds). The runtime's launcher admits and starts the guest,
// including its threads; nothing here launches Wasm itself.
import { realpathSync } from "node:fs"
import { isAbsolute, posix, relative, resolve, sep } from "node:path"
import type { Writable } from "node:stream"

/** One `--dir GUEST=HOST` grant: the guest path where the host directory appears. */
export interface DirectoryGrant {
  readonly guest: string
  readonly host: string
}

export interface KernelCommand {
  /** Host path of the Wasm program. A `--dir` grant must cover it. */
  readonly program: string
  /** Guest arguments after argv[0]. */
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly directories: readonly DirectoryGrant[]
}

/** The kernel takes one Linux host directory; binds alias paths inside it. */
const KERNEL_HOST_DIRECTORIES = 1
const GUEST_ROOT = "/"

const PARENT = ".."

/** Whether a `relative(root, path)` result stays inside root; `..foo` is a name inside it. */
function within(inner: string): boolean {
  return inner !== PARENT && !inner.startsWith(PARENT + sep) && !isAbsolute(inner)
}

/**
 * The absolute guest path of `host` through the deepest grant that covers it, if any. Paths
 * compare after resolving symbolic links, so a program or working directory reached through a
 * link still maps. A grant with a relative guest name, such as Preview 1's `.`, has no absolute
 * place in the guest and maps nothing.
 */
export function guestPathOf(
  host: string,
  directories: readonly DirectoryGrant[],
): string | undefined {
  const target = realpathSync(resolve(host))
  let match: { readonly guest: string; readonly depth: number } | undefined
  for (const grant of directories) {
    if (!posix.isAbsolute(grant.guest)) continue
    const root = realpathSync(resolve(grant.host))
    const inner = relative(root, target)
    if (!within(inner)) continue
    const depth = root.length
    if (match && match.depth >= depth) continue
    match = { guest: posix.join(grant.guest, inner), depth }
  }
  return match?.guest
}

function kernelDirectory(directories: readonly DirectoryGrant[]): DirectoryGrant {
  const [grant] = directories
  if (!grant || directories.length > KERNEL_HOST_DIRECTORIES)
    throw new Error(
      "A shared-memory guest runs on Waffle's kernel, which takes exactly one --dir host directory",
    )
  if (!posix.isAbsolute(grant.guest) || posix.normalize(grant.guest) === GUEST_ROOT)
    throw new Error("Waffle's kernel mounts a --dir host directory at an absolute path below /")
  return { guest: posix.normalize(grant.guest), host: realpathSync(resolve(grant.host)) }
}

function forward(stream: Writable) {
  return {
    // Nothing is kept: every chunk goes straight to the host stream.
    limitBytes: 0,
    onChunk: (bytes: Uint8Array) => void stream.write(bytes),
  }
}

/** The runner's standard input, read only as the guest asks for it. */
function hostInput(): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Uint8Array> = process.stdin[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await chunks.next()
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value)
    },
  })
}

/**
 * Run `command` on a fresh runtime and return its POSIX wait status: the exit code, `128 +
 * signal` after a fatal signal, or 126/127 when the program cannot start. The host directory is
 * mounted read-write, so the guest reads its inputs and writes its outputs in place.
 */
export async function runKernelCommand(command: KernelCommand): Promise<number> {
  const directory = kernelDirectory(command.directories)
  const program = guestPathOf(command.program, [directory])
  if (program === undefined)
    throw new Error(`The --dir host directory must contain the program ${command.program}`)
  const [{ createRuntime }, { nodeWorkers, waitStatus }] = await Promise.all([
    import("@waffle-os/runtime"),
    import("@waffle-os/runtime/adapter/node"),
  ])
  const workers = nodeWorkers()
  const runtime = createRuntime({
    workers,
    mounts: [
      { at: GUEST_ROOT, type: "tmpfs" },
      { at: directory.guest, type: "host", hostPath: directory.host },
    ],
  })
  const stdin = hostInput()
  try {
    const { exit } = await runtime.spawn(program, command.args, {
      cwd: command.cwd,
      env: command.env,
      stdin,
      stdout: forward(process.stdout),
      stderr: forward(process.stderr),
    }).result
    if (!exit) throw new Error(`${program} was stopped before it exited`)
    if (exit.status === null) process.stderr.write(`${program}: cannot start: ${exit.error}\n`)
    return waitStatus(exit)
  } finally {
    await runtime.dispose()
    await workers.exited()
    process.stdin.destroy()
  }
}
