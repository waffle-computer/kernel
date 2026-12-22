import { NAMES, play } from "./play.ts"

Object.assign(globalThis, { names: NAMES, play: (scene: string, ms: number) => play(scene, ms, () => new Worker("/worker.js", { type: "module" })) })
