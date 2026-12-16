import { NULL_DEVICE_PATH, nullDeviceStat } from "../devices.js"
import type { Descriptor } from "../descriptors.js"
import { resolvePath } from "../embedder-paths.js"
import type { DescriptorPath } from "../fd-reopen.js"
import { DeviceNumber, type FileStat, type ResolvedPath } from "../filesystem.js"
import { NodeKinds } from "../node-kinds.js"
import { syntheticFileStat, syntheticFileText, type SyntheticFileName } from "../synthetic-files.js"
import {
  ENOENT,
  FT_FILE,
  followsFinal,
  lookupFlags,
  wasiMachineId,
  wasiRooted,
  type WasiState,
} from "./constants.js"
import { filetype } from "./filestat.js"
import { resolveMissedPath, type PathDir } from "./paths.js"

/** What `path_filestat_get` reports: an inode's stat, an open descriptor's own, or an errno. */
export type PathStatAnswer =
  | number
  | { readonly node: FileStat; readonly filetype: number }
  | { readonly descriptor: Descriptor }

/**
 * The stat a path names (docs/host-abi.md#descriptor-path-behaviour). A followed name is looked up
 * as an open looks it up; a name not followed is the link itself.
 */
export function pathStatAnswer(
  state: WasiState,
  target: PathDir,
  flags: number,
  name: string,
): PathStatAnswer {
  if (followsFinal(lookupFlags(flags), name)) return followedStat(state, target, name)
  return linkStat(state, target, name)
}

/** A descriptor name or a synthetic file answers for itself, while `/dev/null` reports the entry
 * there, if there is one. */
function followedStat(state: WasiState, target: PathDir, name: string): PathStatAnswer {
  const named = resolveMissedPath(state, target.entry, name, true, target.handle)
  if (typeof named === "number") return named
  if (named === undefined) return physicalStat(state, target, name, true) ?? ENOENT
  if ("resolved" in named) return resolvedStat(state, named.resolved) ?? ENOENT
  if ("device" in named) return physicalStat(state, target, name, true) ?? namedStat(state, named)
  return namedStat(state, named)
}

/** A synthetic file or the null device stands in only for a missing entry, and a descriptor name
 * with no link behind it is missing. */
function linkStat(state: WasiState, target: PathDir, name: string): PathStatAnswer {
  const found = physicalStat(state, target, name, false)
  if (found !== undefined) return found
  const missed = resolveMissedPath(state, target.entry, name, false, target.handle)
  if (typeof missed === "number") return missed
  if (missed === undefined || "resolved" in missed || "source" in missed) return ENOENT
  return namedStat(state, missed)
}

/** The entry an ordinary lookup finds, its error, or undefined when it finds nothing. */
function physicalStat(
  state: WasiState,
  { handle, allowAbsolute }: PathDir,
  name: string,
  follow: boolean,
): PathStatAnswer | undefined {
  const fs = state.opts.fs
  const path = resolvePath(fs, handle, name, follow, wasiRooted(state), false, allowAbsolute)
  if (typeof path === "number") return path === ENOENT ? undefined : path
  return resolvedStat(state, path)
}

function resolvedStat(state: WasiState, path: ResolvedPath): PathStatAnswer | undefined {
  return path.node === undefined ? undefined : nodeStat(state.opts.fs.stat(path.node))
}

/**
 * The inode of every null device descriptor, however it was opened, inherited or passed. As on
 * Linux, the device has no inode of its own: it is the filesystem's `/dev/null` node when that
 * is a character device numbered 1:3, such as devfs's, so `fd_filestat_get` and
 * `path_filestat_get` agree. With no entry there, or another kind of entry such as a regular
 * file, it is the runtime's own; `path_open` opens the null device whatever the entry is.
 */
export function nullDeviceNode(state: WasiState): FileStat {
  const fs = state.opts.fs
  const root = state.descriptors.rootPreopen()?.resource
  const directory =
    root?.kind === NodeKinds.DIRECTORY ? root.handle : (fs.rootHandle ?? fs.preopen("/"))
  // The name beneath the root directory, looked up as path_filestat_get looks it up.
  const name = NULL_DEVICE_PATH.slice(1)
  const path = resolvePath(fs, directory, name, true, wasiRooted(state))
  if (typeof path === "number" || path.node === undefined) return nullDeviceStat()
  const node = fs.stat(path.node)
  return node.rdev === DeviceNumber.NULL ? node : nullDeviceStat()
}

function nodeStat(node: FileStat): PathStatAnswer {
  return { node, filetype: filetype(node) }
}

/** The stat a descriptor, device or synthetic file name reports. */
function namedStat(state: WasiState, named: DescriptorPath): PathStatAnswer {
  // As with Linux's magic links, a followed descriptor name reports the open file's stat.
  if ("source" in named) {
    const descriptor = state.descriptors.get(named.source)
    return descriptor ? { descriptor } : ENOENT
  }
  // `/dev/null` stats as an opened `/dev/null` does, however the name reached it.
  if ("device" in named) return nodeStat(nullDeviceNode(state))
  if ("syntheticFile" in named) return syntheticStat(state, named.syntheticFile)
  // Only a cooperative open confirms a terminal device by name; a lookup never returns one.
  return ENOENT
}

function syntheticStat(state: WasiState, file: SyntheticFileName): PathStatAnswer {
  const text = syntheticFileText(file, wasiMachineId(state))
  if (text === undefined) return ENOENT
  return { node: syntheticFileStat(file, text.length), filetype: FT_FILE }
}
