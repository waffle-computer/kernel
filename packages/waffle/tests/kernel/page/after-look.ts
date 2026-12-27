/** With the core in Rust, the page looks in one call and changes something in the next one. Here somebody comes between the two. */
import type { PageFiles } from "../../../kernel/page/page-files.ts"

/** `meanwhile` comes so many times, each right after the page has looked at this path and before it changes something. */
export function afterLook(files: PageFiles, path: string, meanwhile: () => void, times = 1): void {
  const inRust = files.inRust!
  const look = inRust.look.bind(inRust)
  let left = times
  inRust.look = (...given) => {
    const facts = look(...given)
    if (given[0] !== path || left === 0 || typeof facts !== "object") return facts
    left--
    meanwhile()
    return facts
  }
}
/** `meanwhile` comes once, right before the page has Rust give a file its new name. By then it has looked at all of it. */
export function beforeRename(files: PageFiles, meanwhile: () => void): void {
  const inRust = files.inRust!
  const rename = inRust.rename.bind(inRust)
  let isOver = false
  inRust.rename = (...given) => {
    if (!isOver) {
      isOver = true
      meanwhile()
    }
    return rename(...given)
  }
}
