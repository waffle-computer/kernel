// Map command paths into the guest. Only a shared-memory command loads the runtime.
import type { Runtime } from "@waffle-os/runtime"
import { realpathSync, writeSync } from "node:fs"
import { isAbsolute, posix, relative, sep } from "node:path"
import { ErrnoName } from "../packages/waffle/core/control/errno-name.ts"
import { OPEN_DIRS } from "../packages/waffle/kernel/late/start-names.ts"
import { allocateSharedControl } from "../packages/waffle/memory/allocator.ts"
import { atomicsWait } from "../packages/waffle/proc/intrinsics/core.ts"

/** One `--dir GUEST=HOST` grant: the guest path where the host directory appears. */
export interface DirectoryGrant {
  readonly guest: string
  readonly host: string
}

const PARENT = ".."

// Leave .. in the path until the OS has followed any directory link before it.
const hostPathOf = realpathSync.native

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
  const target = hostPathOf(host)
  let match: { readonly guest: string; readonly depth: number } | undefined
  for (const grant of directories) {
    if (!posix.isAbsolute(grant.guest)) continue
    const root = hostPathOf(grant.host)
    const inner = relative(root, target)
    if (!within(inner)) continue
    const depth = root.length
    if (match && match.depth >= depth) continue
    match = { guest: posix.join(grant.guest, inner), depth }
  }
  return match?.guest
}

/** Shell statuses for a program that could not start. */
export const CANNOT_EXECUTE = 126
const NOT_FOUND = 127
const ROOT = "/"
const STDOUT = 1
const STDERR = 2
const BROKEN_PIPE = 141
const PIPE_ERROR = "EPIPE"
const WOULD_BLOCK = "EAGAIN"
const RETRY_MS = 1
const IDLE = 0
const SEARCHABLE = 0o555
const SHARED_MODE = 0o1777
const IO_ERROR = 1

interface KernelCommand {
  readonly program: string
  readonly directory: DirectoryGrant
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env: Readonly<Record<string, string>>
}

// A host can set O_NONBLOCK on its standard descriptors. The command callback is
// synchronous, so wait for room without queuing more chunks or spinning on EAGAIN.
let pause: Int32Array | undefined
type Write = (fd: number, bytes: Uint8Array, offset: number, length: number) => number
export function writeAll(fd: number, bytes: Uint8Array, write: Write = writeSync): void {
  let offset = 0
  while (offset < bytes.length) {
    try {
      const written = write(fd, bytes, offset, bytes.length - offset)
      if (!written) throw new Error("No progress writing command output")
      offset += written
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === WOULD_BLOCK)) throw error
      pause ??= new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
      atomicsWait(pause, 0, IDLE, RETRY_MS)
    }
  }
}

// A broken pipe throws inside the callback. The kernel ends the guest before disposal.
class OutputFailure extends Error {}

function forward(fd: number) {
  const onChunk = (bytes: Uint8Array): undefined => {
    try {
      writeAll(fd, bytes)
    } catch (cause) {
      throw new OutputFailure(String(cause), { cause })
    }
  }
  return { limitBytes: 0, onChunk }
}

function report(message: string): void {
  try {
    writeAll(STDERR, Buffer.from(message + "\n"))
  } catch {
    // stderr itself can be the closed pipe. Keep the original failure status.
  }
}

class InputFailure extends Error {}

function hostInput(): ReadableStream<Uint8Array> {
  let chunks: AsyncIterator<Uint8Array> | undefined
  return new ReadableStream<Uint8Array>({
    cancel() {
      if (chunks) process.stdin.destroy()
    },
    async pull(controller) {
      try {
        chunks ??= process.stdin[Symbol.asyncIterator]()
        const chunk = await chunks.next()
        if (chunk.done) controller.close()
        else controller.enqueue(chunk.value)
      } catch (cause) {
        throw new InputFailure(String(cause), { cause })
      }
    },
  })
}

/** The runtime is fresh and has no mounts of the host yet. Do not let generated files
 * disappear into its temporary directories or the parents of a nested grant. */
async function mountGrant(runtime: Runtime, at: string, hostPath: string): Promise<void> {
  for (const path of OPEN_DIRS) await runtime.filesystem.remove(path)
  await runtime.mounts.mount({ type: "host", at, hostPath, createMountPoint: true })
  for (let parent = posix.dirname(at); parent !== ROOT; parent = posix.dirname(parent))
    await runtime.filesystem.chmod(parent, SEARCHABLE)
}

/** Execute the mounted file itself. Its guest path is argv[0] and the kernel checks execute permission. */
async function execute(command: KernelCommand): Promise<number> {
  const { directory, args, env } = command
  if (!directory.host) throw new Error("--dir requires a non-empty host path")
  const at = posix.normalize(directory.guest)
  if (!posix.isAbsolute(at) || at === ROOT)
    throw new Error("Waffle's kernel mounts a --dir host directory at an absolute path below /")
  const hostPath = hostPathOf(directory.host)
  const mounted = [{ guest: at, host: hostPath }]
  const program = guestPathOf(command.program, mounted)
  if (program === undefined)
    throw new Error(`The --dir host directory must contain the program ${command.program}`)

  const cwd = command.cwd ?? guestPathOf(process.cwd(), mounted) ?? ROOT
  const { createRuntime } = await import("@waffle-os/runtime")
  // Keep shared memory for named semaphores, but no writable /run for generated files.
  const runtime = createRuntime({
    mounts: [
      { at: ROOT, type: "tmpfs" },
      { at: "/proc", type: "procfs" },
      { at: "/dev", type: "devfs" },
      { at: "/dev/shm", type: "tmpfs", rootMode: SHARED_MODE, createMountPoint: true },
    ],
  })
  try {
    await mountGrant(runtime, at, hostPath)
    const { exit } = await runtime.run(program, args, {
      cwd,
      env,
      stdin: hostInput,
      stdout: forward(STDOUT),
      stderr: forward(STDERR),
    })
    if (!exit) throw new Error(`${program} was stopped before it exited`)
    if (exit.status !== null) return exit.status
    report(`${program}: cannot start: ${exit.error}`)
    return exit.error === ErrnoName.ENOENT ? NOT_FOUND : CANNOT_EXECUTE
  } finally {
    await runtime.dispose()
  }
}

/** The runtime itself may fail to load or start before it can give us a guest status. */
export async function runKernelCommand(command: KernelCommand): Promise<number> {
  try {
    return await execute(command)
  } catch (error) {
    if (error instanceof InputFailure) {
      report(`${command.program}: cannot read input: ${error.message}`)
      return IO_ERROR
    }
    if (error instanceof OutputFailure) {
      const { cause } = error
      report(`${command.program}: cannot write output: ${error.message}`)
      if (cause instanceof Error && "code" in cause && cause.code === PIPE_ERROR) return BROKEN_PIPE
      return IO_ERROR
    }
    report(`${command.program}: cannot start: ${String(error)}`)
    return CANNOT_EXECUTE
  }
}
