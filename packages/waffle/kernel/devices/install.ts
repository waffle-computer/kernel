import type { Feature } from "../feature.ts"
import { addConsole } from "./console.ts"

/** Devices with a name in `/dev`, beside those of the kernel's core. */
export const devices: Feature = { calls: addConsole }
