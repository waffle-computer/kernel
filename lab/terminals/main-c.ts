/**
 * Load this first and `lab/move/run.ts` runs main's own C test programs with what is in this folder:
 * BUN_OPTIONS=--preload=$PWD/lab/terminals/main-c.ts bun lab/move/run.ts libc-pty-parity
 */
import { modules } from "../combined/modules.ts"
import { addDevices } from "./devices.ts"
import "./install.ts"

let hasDevices = false
modules.calls.push(({ files }) => {
  if (hasDevices) return
  hasDevices = true
  // Without a disk nothing waits, so they are there before the first program is.
  void addDevices(files)
})
