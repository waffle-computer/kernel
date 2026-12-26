/** For a module that a page names with `registerAdapter`: what it exports, and what it can use of the program and the kernel. */
export type { GuestMemory } from "./kernel/abi/wire.js"
export type { Adapter, MakeAdapter } from "./kernel/lane/adapters.js"
export type { LaneCalls } from "./kernel/lane/caller.js"
