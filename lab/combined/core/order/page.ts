import { NAMES, play } from "./play.ts"

Object.assign(globalThis, { names: NAMES, play: (scene: string, ms: number, core?: string) => play(scene, ms, core, () => new Worker("/worker.js", { type: "module" })) })
