//! The part of a system call that is beside the program. Each instance of a program has one of its own. It sees the program's
//! memory and nothing else: bytes go to the kernel's module in registers, or JavaScript puts them onto the Worker's stage there.
//! It never learns an address of the kernel.
//!
//! With the feature `lane` it is something else: one instance for all programs in Workers of their own, which the kernel's memory
//! never reaches. What takes the place of a program's memory then is said in `program`.
//!
//! Every exported function has the name and the signature of an import of the program. What this module can't make goes on to the
//! host, which offers the same call in the module `slow`: a call that is about a folder of the computer, which whoever has mounted it
//! answers there, and what only the host can do, such as beginning a thread. Every other call is made here. Behind a lane JavaScript
//! makes what goes on to the host when this module is through with the call.
//!
//! `program`, `registers`, `turns` and `host` have what is unsafe: they touch the program's memory, pass more to a call than Rust
//! can, have this module's globals, and know what JavaScript offers. In the files of the features only the names and types of
//! imports and exports are.
#![no_std]
#![cfg_attr(
    feature = "lane",
    expect(
        dead_code,
        reason = "what only the calls have that a program behind a lane doesn't make here"
    )
)]
#![feature(asm_experimental_arch)]

mod again;
mod alarms;
mod asks;
mod attributes;
mod children;
mod cwd;
mod descriptors;
mod disk;
mod epoll;
mod events;
mod fifos;
mod folder;
// Nobody shares the memory of a program behind a lane.
#[cfg(not(feature = "lane"))]
mod futexes;
mod groups;
mod homes;
mod host;
mod kill;
mod limits;
mod listing;
mod locks;
#[cfg(not(feature = "lane"))]
mod mappings;
mod memory_files;
mod messages;
mod names;
mod notices;
mod onward;
mod passing;
mod paths;
mod polls;
mod positions;
mod program;
mod registers;
mod resizes;
mod saves;
mod signals;
mod sleeps;
mod sockets;
mod starts;
mod streams;
mod system;
mod terminals;
mod threads;
mod turns;
mod volumes;
mod waits;

use abi::layout::Errno;
use abi::{Answer, Failure, LongAnswer, RefusalOf, Reply};
use onward::Led;
use program::Path;
use starts::Starts;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// What came of a call that the host may have to make, mostly because it can be about a folder of the computer. `None` when it has to.
type Here<T> = Option<Result<T, Failure>>;

/// Makes a call of the kernel, and again for as long as it cannot get the lock, or until the disk has brought what it needs.
#[inline(always)]
fn once_free(mut call: impl FnMut() -> Answer) -> Result<u32, Failure> {
    or_no_answer(until_free(|| call().result()))
}
/// The same for one with a [`LongAnswer`].
#[inline(always)]
fn once_free_long(mut call: impl FnMut() -> LongAnswer) -> Result<u64, Failure> {
    or_no_answer(until_free(|| call().result()))
}
/// The same for a call that can be about a folder of the computer.
#[inline(always)]
fn once_free_here(mut call: impl FnMut() -> Answer) -> Here<u32> {
    until_free(|| call().result())
}
#[inline(always)]
fn once_free_long_here(mut call: impl FnMut() -> LongAnswer) -> Here<u64> {
    until_free(|| call().result())
}
/// How a call ends that the kernel can't make, and nobody else either. Nothing that a program does brings that about.
#[inline(always)]
fn no_answer() -> Failure {
    Errno::EIO.into()
}
/// For a call that is about no folder of the computer, or for which the kernel answers itself when it is.
#[inline(always)]
fn or_no_answer<T>(came: Here<T>) -> Result<T, Failure> {
    came.unwrap_or_else(|| Err(no_answer()))
}
#[inline(always)]
fn until_free<T>(mut call: impl FnMut() -> Result<T, RefusalOf<Failure>>) -> Here<T> {
    let mut asked = 0;
    loop {
        match call() {
            Ok(value) => return Some(Ok(value)),
            Err(RefusalOf::Errno(failure)) => return Some(Err(failure)),
            Err(RefusalOf::Outside) => return None,
            // Calls with a path have `Starts` for the last one.
            Err(RefusalOf::NotHere | RefusalOf::FromPage) => return Some(Err(no_answer())),
            Err(RefusalOf::Busy) => host::wait_for_lock(),
            Err(RefusalOf::Needs) => {
                if let Err(failure) = disk::bring(asked) {
                    return Some(Err(failure));
                }
                asked += 1;
            }
        }
    }
}
/// A call with one path, which starts at `directory` when it is relative, or goes on where `led` says.
#[inline(always)]
fn with_path(
    mut led: Led,
    directory: i32,
    path: Path,
    call: impl Fn(i32, Path) -> Answer,
) -> Here<u32> {
    Starts::at(directory).find(|directory, _| call(directory, led.first(path)).result())
}
/// The errno of a call that has nothing else to tell, as Preview 1 returns it.
#[inline(always)]
fn errno_of<T>(result: Result<T, Failure>) -> i32 {
    result.map_or_else(Failure::number, |_| abi::layout::wire::SUCCESS)
}
/// What the kernel would have answered to a step, when somebody else has found out that it can't be made.
#[inline(always)]
fn replied(came: Result<Reply, Failure>) -> Reply {
    came.unwrap_or_else(|failure| Reply::with(Answer::from_number(-failure.number()), 0))
}
/// The result, or the errno below zero, as Waffle's own imports return it.
#[inline(always)]
fn or_negative(result: Result<u32, Failure>) -> i32 {
    result.map_or_else(|failure| -failure.number(), |value| value as i32)
}
