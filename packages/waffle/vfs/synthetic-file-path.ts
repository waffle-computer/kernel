import { bytesEqual, encodeBytePath, isDot } from "./bytes.js"
import { decodePathBytes } from "../core/path-bytes.js"
import type { ExpandedNames, WalkStop, WasiEngineHost } from "./engine-helpers.js"
import type { CallerContext } from "./types.js"
import { servedSyntheticFile, SyntheticDirectory } from "../core/synthetic-files.js"

const ETC_NAME = encodeBytePath(SyntheticDirectory.NAME)
const ETC_PATH = encodeBytePath(SyntheticDirectory.PATH)

/**
 * Whether a path whose walk, with every link followed, ended at `stop` names a synthetic `/etc`
 * file the root serves (core/synthetic-files.ts, docs/host-abi.md): a missing served entry of the
 * physical `/etc`, or the root's `etc/<entry>` when no physical `/etc` exists. A trailing slash or
 * a component after the entry does not.
 */
export async function namesSyntheticFile(
  host: WasiEngineHost,
  stop: WalkStop,
  caller: CallerContext,
  hasMachineId: boolean,
  expanded: ExpandedNames,
): Promise<boolean> {
  if (stop.trailingSlash) return false
  if (stop.rest.length > 0) return entersMissingEtc(host, stop, caller, hasMachineId)
  // The leaf decides first, so a missing path outside the table costs no `/etc` lookup.
  if (servedSyntheticFile(decodePathBytes(stop.name), hasMachineId) === undefined) return false
  return isPhysicalEtc(host, stop, caller, expanded)
}

/** Whether the walk needed the root's missing `etc` and then only a served entry's name. */
function entersMissingEtc(
  host: WasiEngineHost,
  stop: WalkStop,
  caller: CallerContext,
  hasMachineId: boolean,
): boolean {
  if (!bytesEqual(stop.name, ETC_NAME)) return false
  // Opening a path that goes on after the virtual `/etc/localtime` finds no served file either.
  if (stop.viaVirtualLocaltime) return false
  const { rootMount, rootDir } = host.policyFor(caller, true)
  if (stop.mount.id !== rootMount.id || stop.dir !== rootDir) return false
  // The next name is last in `rest`, so the entry the path ends with is first.
  if (stop.rest.findLastIndex((next) => !isDot(next)) !== 0) return false
  return servedSyntheticFile(decodePathBytes(stop.rest[0]!), hasMachineId) !== undefined
}

async function isPhysicalEtc(
  host: WasiEngineHost,
  stop: WalkStop,
  caller: CallerContext,
  expanded: ExpandedNames,
): Promise<boolean> {
  try {
    const etc = await host.resolve(ETC_PATH, { ...host.policyFor(caller, true), expanded })
    return etc.kind === "existing" && etc.mount.id === stop.mount.id && etc.inode.ino === stop.dir
  } catch {
    return false
  }
}
