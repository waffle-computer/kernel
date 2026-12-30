/** The TypeScript store releases the lock itself. In Rust the disk instance reports each release. */
import { coreInTypescript } from "./calls-in-typescript.ts"
import { useCore } from "./volume-program.ts"

export * from "./volume-program.ts"

useCore(coreInTypescript)
