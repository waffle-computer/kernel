/** What the browser's memory is made of, by the kind of mapping that Linux names. */
import { readdirSync, readFileSync } from "node:fs"

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    // The process ended meanwhile.
    return ""
  }
}
function childrenOf(pid: number): number[] {
  try {
    return readdirSync(`/proc/${pid}/task`).flatMap((task) => read(`/proc/${pid}/task/${task}/children`).trim().split(/\s+/).filter(Boolean).map(Number))
  } catch {
    return []
  }
}
/** `kind` of one mapping, from its permissions and its name. */
function kindOf(rights: string, name: string): string {
  if (/^(\/memfd|\/dev\/shm|\/dev\/zero|\/SYSV)/.test(name) || name.includes("(deleted)")) return "shared memory"
  if (name.startsWith("/")) return "files"
  if (rights.includes("x")) return "code made at run time"
  if (name.startsWith("[")) return name.startsWith("[anon") ? name : "stacks and heap"
  return rights[3] === "s" ? "shared memory" : "other private memory"
}
const HEAD = /^[0-9a-f]+-[0-9a-f]+ (\S+) \S+ \S+ \S+\s*(.*)$/
/** MiB of proportional share for each kind, over all processes of the browser that this process started. */
export function mappings(): Record<string, number> {
  const sums: Record<string, number> = {}
  const queue = childrenOf(process.pid).filter((pid) => read(`/proc/${pid}/comm`).trim() !== "bun")
  for (const pid of queue) {
    queue.push(...childrenOf(pid))
    let kind = ""
    for (const line of read(`/proc/${pid}/smaps`).split("\n")) {
      const head = HEAD.exec(line)
      if (head) kind = kindOf(head[1]!, head[2]!)
      if (line.startsWith("Pss:")) sums[kind] = (sums[kind] ?? 0) + Number(line.split(/\s+/)[1]) / 1024
    }
  }
  return Object.fromEntries(Object.entries(sums).map(([kind, mib]) => [kind, Math.round(mib * 10) / 10]))
}
