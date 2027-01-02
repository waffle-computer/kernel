import type { Case } from "../case.ts"

/** For cases that map files. In Bun the new kernel has no Worker that could, as it has none for threads. */
export const mapsFiles = (one: Case): Case => ({ ...one, threads: true })
