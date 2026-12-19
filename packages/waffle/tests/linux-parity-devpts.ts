import { readFileSync } from "node:fs"

/** What Waffle gives a new terminal, and what most Linux distributions mount `/dev/pts` with. */
const WAFFLE_TERMINAL = "mode=620 group=5"

/**
 * The mode and group Linux gives a new terminal under `mounts`, the text of `/proc/self/mounts`.
 * They are mount options of devpts: Debian and Fedora use `mode=620`, Ubuntu 26.04 uses `mode=600`.
 * Without a `gid` option a terminal gets the group of the process that opens it.
 */
export function mountedTerminal(mounts: string, processGroup: number): string {
  const mount = mounts
    .split("\n")
    .map((line) => line.split(" "))
    .findLast(([, path, type]) => path === "/dev/pts" && type === "devpts")
  const options = new Map(
    mount?.[3]?.split(",").map((option) => option.split("=", 2) as [string, string]),
  )
  const mode = options.get("mode")
  if (mode === undefined) throw new Error("no devpts mounted on /dev/pts")
  return `mode=${mode} group=${options.get("gid") ?? processGroup}`
}

/**
 * What a native parity fixture prints on this host, from the `.expected` text that Waffle must print
 * exactly.
 */
export function expectedOnThisHost(expected: string): string {
  if (!expected.includes(WAFFLE_TERMINAL)) return expected
  const mounts = readFileSync("/proc/self/mounts", "utf8")
  return expected.replace(WAFFLE_TERMINAL, mountedTerminal(mounts, process.getgid!()))
}
