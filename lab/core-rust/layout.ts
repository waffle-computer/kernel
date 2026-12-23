/** The numbers of the tables in Rust, as `packages/waffle/tooling/kernel-tables.ts` makes them. */
import { kernelTables, RUST } from "../../packages/waffle/tooling/kernel-tables.ts"

export const layoutSource = (): string => kernelTables().get(RUST)!
