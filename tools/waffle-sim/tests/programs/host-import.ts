import { readFileSync } from "node:fs"

/** Reaches the host's files, which no simulated program may do. */
export function read(path: string): string {
  return readFileSync(path, "utf8")
}
