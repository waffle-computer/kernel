/**
 * What the core's build and whoever loads it both know of a module. The build depends on this file and on few others, so that
 * CI builds the core again only when something about it has changed.
 */

/** The custom section of `CORE_FILE` with the small module beside programs, because each file that a page asks for delays its start. */
export const BRIDGE_SECTION = "bridge"
/** The custom section of both files that says of which build they are, see `mustBeOurs` in `kernel/core/load.ts`. */
export const BUILD_SECTION = "build"
/** What the module beside a program has for a call that broke down, and the import that says what an exception is. */
export const CUT_OFF = "cut_off"
export const THROWN = ["turns", "thrown"] as const
/**
 * In front of the name of a function that answers with an i64. Only other modules may call it, because JavaScript in Firefox can run
 * such a function twice, see `forJavaScript` in `scripts/kernel-module.ts`. What JavaScript calls has the name without this.
 */
export const WIDE = "wide:"
/** What keeps the lower half of such an answer for JavaScript. */
export const KEEP_MORE = "keep_more"
/** A memory of one page or more that no thread shares, as a module says it. The page is written so that it has `LIMITS_BYTES`. */
export const ALONE = /* @__PURE__ */ Uint8Array.of(0x00, 0x81, 0x80, 0x80, 0x00)
/** What says that a memory is shared, and has one page to 65,536. `scripts/kernel-module.ts` looks that it is that long. */
export const LIMITS_BYTES = 5

const EXTERNREF = 0x6f
// Four opcodes of their own, because all of `WasmOp` would come along into the Worker of the lanes.
const [BLOCK, TRY_TABLE, END, RETURN] = [0x02, 0x1f, 0x0b, 0x0f] as const
type Bytes = readonly number[]
/**
 * What goes wrong inside a call, such as a full stack, is an exception of JavaScript, and a program could catch that and go on
 * although the call is only half done. So it ends here. The function that the program has called notes it in `broken` and
 * traps, which no program can catch, and the host cleans up when the program has left, see `Host.outcome`. The program's own
 * exceptions pass, such as a `longjmp` out of a signal handler. So does a trap. To enter a `try_table` costs nothing: engines
 * look up who catches only when something is thrown.
 *
 * `code` is the function's without its last `end`, and `caught` what becomes of the exception, which is on the stack. The tag is
 * the module's first.
 */
export const guarded = (code: Bytes, result: number, caught: Bytes): number[] =>
  [BLOCK, EXTERNREF, TRY_TABLE, result, 1, 0, 0, 0].concat(code, [END, RETURN, END], caught)
