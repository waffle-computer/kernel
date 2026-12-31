/** What programs for several threads need of the simulator. They are bundled with it, so nothing here may start a process. */
export {
  type Context,
  Happened,
  type Note,
  type Rules,
  type Subject,
  type WasmAlone,
  type WasmContext,
  type Watch,
  type Watching,
} from "../../../../tools/waffle-sim/threads/subject.ts"

/** The simulator also runs suites without code in WebAssembly. Those at the kernel's tables always have its core. */
export function needed<Given>(given: Given | undefined): Given {
  if (given === undefined) throw new Error("this suite needs the kernel's core")
  return given
}
