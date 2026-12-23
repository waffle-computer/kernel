//! The part of a system call that is beside the program. Each instance of a program has one of its own. It sees the program's
//! memory and nothing else: bytes go to the kernel's module in registers, or JavaScript puts them onto the Worker's stage there.
//! It never learns an address of the kernel.
//!
//! Every function has the signature of the import it stands in for. What the kernel answers with `NOT_HERE`, and anything
//! unusual, goes on to the import that was there before, as if this module did not exist.
#![no_std]
#![feature(asm_experimental_arch)]

use abi::Answer;
use core::arch::{asm, global_asm};

mod children;
mod descriptors;
mod paths;
mod program;
mod signals;
mod streams;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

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
/// What only JavaScript can do for a call.
mod host {
    #[link(wasm_import_module = "host")]
    unsafe extern "C" {
        /// Wait until the caller's wake word is no longer `seen`, and run the signal handlers that are due. 0 to make the call
        /// again, or the errno with which it ends. It does not return to a program that has ended.
        pub fn wait(seen: u32) -> i32;
        /// The same for a call that has done a part. It ends with that part when a handler has run, as on Linux.
        pub fn wait_for_rest(seen: u32) -> i32;
        pub fn wait_for_child(seen: u32) -> i32;
        /// Wait until the lock was free once, and repair what an earlier call left. It does not return to a Worker that was told
        /// to stop.
        pub fn wait_for_lock();
        /// The kernel's module cannot let go of the open file that this call kept.
        pub fn let_go();
        /// Nobody can read what the caller writes. The errno, once its handler has run.
        pub fn broken_pipe() -> i32;
        /// So many bytes of the write to `fd` that is made next are out already. It goes on in the open file that this call kept.
        pub fn progress(bytes: u32, fd: i32);
    }
}
#[inline(always)]
fn caller() -> u32 {
    let value: u32;
    unsafe {
        asm!("global.get current", "local.set {}", out(local) value, options(pure, readonly, nostack))
    };
    value
}
macro_rules! global {
    ($get:ident $set:ident $name:literal) => {
        #[inline(always)]
        fn $get() -> i32 {
            let value: i32;
            unsafe { asm!(concat!("global.get ", $name), "local.set {}", out(local) value, options(readonly, nostack)) };
            value
        }
        #[inline(always)]
        fn $set(value: i32) {
            unsafe { asm!("local.get {}", concat!("global.set ", $name), in(local) value, options(nostack)) };
        }
    };
}
global!(budget set_budget "budget");
global!(masks set_masks "masks");
/// Whether the program may make a call here and go on without a look at the clock. A long path counts as several.
#[inline(always)]
fn has_turns(bytes: u32) -> bool {
    budget() > units(bytes)
}
#[inline(always)]
fn units(bytes: u32) -> i32 {
    1 + (bytes >> PATH_PER_CALL_BITS) as i32
}
const PATH_PER_CALL_BITS: u32 = 7;
/// 0 or an errno, as a program gets it.
#[inline(always)]
fn errno_of(answer: Answer) -> i32 {
    -answer.0
}
/// End a call that needed no JavaScript.
#[inline(always)]
fn answer(call: Call, result: i32, bytes: u32) -> i32 {
    taken(call);
    set_budget(budget() - units(bytes));
    result
}
/// The calls, by the numbers that a test counts them with.
#[derive(Clone, Copy)]
enum Call {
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
#[cfg(feature = "checked")]
#[link(wasm_import_module = "test")]
unsafe extern "C" {
    fn tell(call: i32, needed: i32, path: u32, bytes: u32);
}
#[inline(always)]
fn taken(_call: Call) {
    #[cfg(feature = "checked")]
    unsafe {
        tell(_call as i32, 0, 0, 0)
    };
}
#[inline(always)]
fn missed(_call: Call, _path: u32, _bytes: u32) {
    #[cfg(feature = "checked")]
    unsafe {
        tell(_call as i32, 1, _path, _bytes)
    };
}
/// Makes a call of the kernel again for as long as it cannot get the lock.
macro_rules! once_free {
    ($call:expr) => {
        loop {
            let answer: Answer = $call;
            if answer != Answer::BUSY {
                break answer;
            }
            host::wait_for_lock();
        }
    };
}
pub(crate) use once_free;
