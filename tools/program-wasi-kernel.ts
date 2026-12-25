// Where a host path is in the guest. The command runner hands a guest that imports its memory
// (`wasm32-wasip1-threads`, and shared-memory `wasm32-wasip1` builds) to Waffle's own kernel, which
// can't mount directories of the host yet.
import { realpathSync } from "node:fs"
import { isAbsolute, posix, relative, resolve, sep } from "node:path"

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

/** The stock Preview 1 host cannot run such a guest, so it is refused by name. */
export function refuseKernelCommand(program: string): never {
  throw new Error(
    `${program} imports its memory, so only Waffle's kernel can run it, and that can't mount directories of the host yet`,
  )
}
