//! Who is calling, and how often a program may call before it has to look at the clock. The host has all of it in globals.
use core::arch::{asm, global_asm};

// `current` says who is calling: the process's row, and its Worker's number above that. The host sets it when a process enters
// the instance. A program gets functions from this module and never the global.
//
// `budget` is how many more calls the programs of this Worker may make before the next look at the clock, as the host counts
// them. The import that was there before looks at the clock, so the last call of each budget is its. `masks` is the same for
// changes of the signal mask, which the host counts apart.
global_asm!(
    ".globaltype current, i32",
    ".globl current",
    "current:",
    ".globaltype budget, i32",
    ".import_module budget, turns",
    ".import_name budget, budget",
    ".globaltype masks, i32",
    "masks:",
);
// Every call of a program ends here when it breaks down, as by a full stack: `scripts/kernel-module.ts` puts a `catch` around
// each exported function that comes to this. A program could catch the exception and go on although the call is only half done,
// but it cannot catch a trap. The host finds the exception in `broken` when the program has left.
global_asm!(
    ".globaltype broken, externref",
    ".import_module broken, turns",
    ".import_name broken, broken",
    ".globl cut_off",
    ".type cut_off, @function",
    "cut_off:",
    ".functype cut_off (externref) -> ()",
    "local.get 0",
    "global.set broken",
    "unreachable",
    "end_function",
);
macro_rules! global {
    ($get:ident $name:literal) => {
        #[inline(always)]
        fn $get() -> i32 {
            let value: i32;
            // SAFETY: the global is made or imported above with this type. This leaves the operand stack as it was.
            unsafe { asm!(concat!("global.get ", $name), "local.set {}", out(local) value, options(readonly, nostack)) };
            value
        }
    };
    ($get:ident $set:ident $name:literal) => {
        global!($get $name);
        #[inline(always)]
        fn $set(value: i32) {
            // SAFETY: as above, and it can be changed.
            unsafe { asm!("local.get {}", concat!("global.set ", $name), in(local) value, options(nostack)) };
        }
    };
}
global!(budget set_budget "budget");
global!(masks set_masks "masks");
/// Who is calling, as each call of the kernel begins.
#[inline(always)]
pub fn caller() -> u32 {
    let value: u32;
    // SAFETY: as above. The host changes it only between two calls, so one look is as good as two.
    unsafe {
        asm!("global.get current", "local.set {}", out(local) value, options(pure, readonly, nostack))
    };
    value
}

/// Nothing when the program has to look at the clock. A long path counts as several calls.
#[inline(always)]
pub fn turns(path_bytes: u32) -> Option<()> {
    if budget() > units(path_bytes) {
        Some(())
    } else {
        None
    }
}
#[inline(always)]
fn units(path_bytes: u32) -> i32 {
    const PATH_PER_CALL_BITS: u32 = 7;
    1 + (path_bytes >> PATH_PER_CALL_BITS) as i32
}
/// Moving so many bytes counts as one call more.
const BYTES_PER_CALL_BITS: u32 = 14;
#[inline(always)]
pub fn spend(bytes: u32) {
    set_budget(budget() - (bytes >> BYTES_PER_CALL_BITS) as i32);
}
/// Nothing when a call that has moved so many bytes has to look at the clock before it moves more. It has not spent them yet.
#[inline(always)]
pub fn turns_after(bytes: u32) -> Option<()> {
    if budget() > (bytes >> BYTES_PER_CALL_BITS) as i32 {
        Some(())
    } else {
        None
    }
}
/// Ends a call that needed no JavaScript, with its result.
#[inline(always)]
pub fn finish(call: Call, path_bytes: u32, result: i32) -> i32 {
    taken(call);
    set_budget(budget() - units(path_bytes));
    result
}
/// Counts a change of the signal mask. Nothing when it is time to give way once.
#[inline(always)]
pub fn mask_turns() -> Option<()> {
    const A_TURN: i32 = 256;
    let made = masks() + 1;
    set_masks(if made < A_TURN { made } else { 0 });
    if made < A_TURN { Some(()) } else { None }
}

/// The calls, by the numbers that a test counts them with.
#[derive(Clone, Copy)]
pub enum Call {
    Open = 0,
    OpenPrivately = 1,
    Close = 2,
    Dup = 3,
    DupTo = 4,
    Stat = 5,
    Mask = 6,
    Read = 7,
    Write = 8,
    Pipe = 9,
    Wait = 10,
}
// Say whether a call needed JavaScript. Only in the build for tests.
// SAFETY: a test offers this function with this type. It takes numbers, and looks at the address itself.
#[cfg(feature = "checked")]
#[link(wasm_import_module = "test")]
unsafe extern "C" {
    safe fn tell(call: i32, needed: i32, path: u32, bytes: u32);
}
#[inline(always)]
pub fn taken(_call: Call) {
    #[cfg(feature = "checked")]
    tell(_call as i32, 0, 0, 0);
}
/// The import that was there before makes this call. For one with a path, that and its length.
#[inline(always)]
pub fn missed(_call: Call, _path: u32, _bytes: u32) {
    #[cfg(feature = "checked")]
    tell(_call as i32, 1, _path, _bytes);
}
