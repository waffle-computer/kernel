// Map command paths into the guest. Only a shared-memory command loads the runtime.
import { realpathSync } from "node:fs"
import { isAbsolute, posix, relative, resolve, sep } from "node:path"
import type { Writable } from "node:stream"
import { ErrnoName } from "../packages/waffle/core/control/errno-name.ts"

/** One `--dir GUEST=HOST` grant: the guest path where the host directory appears. */
export interface DirectoryGrant {
  readonly guest: string
  readonly host: string
}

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

/** Shell statuses for a program that could not start. */
export const CANNOT_EXECUTE = 126
const NOT_FOUND = 127
const ROOT = "/"

interface KernelCommand {
  readonly program: string
  readonly directory: DirectoryGrant
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

/** Do not retain a second copy of a generator's output in the command result. */
function forward(stream: Writable) {
  return {
    limitBytes: 0,
    onChunk: (bytes: Uint8Array) => void stream.write(bytes),
  }
}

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

/** Execute the mounted file itself. Its guest path is argv[0] and the kernel checks execute permission. */
export async function runKernelCommand(command: KernelCommand): Promise<number> {
  const { directory, args, cwd, env } = command
  const at = posix.normalize(directory.guest)
  if (!posix.isAbsolute(at) || at === ROOT)
    throw new Error("Waffle's kernel mounts a --dir host directory at an absolute path below /")
  const hostPath = realpathSync(directory.host)
  const program = guestPathOf(command.program, [{ guest: at, host: hostPath }])
  if (program === undefined)
    throw new Error(`The --dir host directory must contain the program ${command.program}`)

  const { createRuntime } = await import("@waffle-os/runtime")
  const runtime = createRuntime()
  try {
    await runtime.mounts.mount({ type: "host", at, hostPath, createMountPoint: true })
    const { exit } = await runtime.run(program, args, {
      cwd,
      env,
      stdin: hostInput(),
      stdout: forward(process.stdout),
      stderr: forward(process.stderr),
    })
    if (!exit) throw new Error(`${program} was stopped before it exited`)
    if (exit.status !== null) return exit.status
    process.stderr.write(`${program}: cannot start: ${exit.error}\n`)
    return exit.error === ErrnoName.ENOENT ? NOT_FOUND : CANNOT_EXECUTE
  } finally {
    // A generator that never read stdin can finish while the parent still has the pipe open.
    process.stdin.destroy()
    await runtime.dispose()
  }
}
