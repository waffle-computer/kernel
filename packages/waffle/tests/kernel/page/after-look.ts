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
/** `meanwhile` comes each time right before the page has Rust take a name away. By then it has looked at the file. */
export function beforeUnlink(files: PageFiles, meanwhile: () => void): void {
  const inRust = files.inRust!
  const unlink = inRust.unlink.bind(inRust)
  inRust.unlink = (...given) => {
    meanwhile()
    return unlink(...given)
  }
}
/** Comes in place of a step of the page or of one of its calls, and makes that itself. */
export type Around = <T>(call: () => T) => T

/** Around each step of the page. */
export function aroundSteps(files: PageFiles, around: (step: () => number) => number): void {
  const patient = files.patient.bind(files)
  files.patient = (step) => patient(() => around(step))
}
/** Around each part of the names in a directory that the page reads. `isFirst`: it begins with the first of them. */
export function aroundListing(
  files: PageFiles,
  around: (read: () => number | undefined, isFirst: boolean) => number | undefined,
): void {
  const reader = files.inRust!
  const readdir = reader.readdir.bind(reader)
  reader.readdir = (handle, after, each) => around(() => readdir(handle, after, each), after === 0)
}
/** Around each look. The changes come between two of them. */
export function aroundLooks(files: PageFiles, around: Around): void {
  const inRust = files.inRust!
  const look = inRust.look.bind(inRust)
  inRust.look = (...given) => around(() => look(...given))
}
/** Around each call with which the page removes something. */
export function aroundRemoval(files: PageFiles, around: Around): void {
  const inRust = files.inRust!
  const open = inRust.open.bind(inRust)
  const rmdir = inRust.rmdir.bind(inRust)
  const unlink = inRust.unlink.bind(inRust)
  aroundLooks(files, around)
  inRust.open = (...given) => around(() => open(...given))
  inRust.rmdir = (...given) => around(() => rmdir(...given))
  inRust.unlink = (...given) => around(() => unlink(...given))
}
