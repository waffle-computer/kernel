//! Waiting for what a call needs from the disk before it can be made: names, pages or room.
use crate::host;
use crate::turns::caller;
use crate::waits::Handled;
use abi::{Failure, RefusalOf, StopOf};

mod kernel {
    use abi::{LongAnswer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn ask_disk(caller: u32, asked: u32) -> LongAnswer;
        pub safe fn one_more_asked(caller: u32) -> u32;
        pub safe fn is_brought(caller: u32, what: u64) -> Reply;
    }
}

/// Has the disk Worker bring what the last call needed, and waits until that is there. `asked` is how often this call has done so
/// before. No signal ends it, as on Linux.
#[inline(always)]
pub fn bring(asked: u32) -> Result<(), Failure> {
    Failure::from_wait(errno_of_bringing(asked))
}
/// By how much the count of a call grows with what it needs now, before it waits for that. Questions about names count by themselves.
/// Only a call that has `Starts` can have some. All others may count by ones.
#[inline(always)]
pub fn one_more_asked() -> u32 {
    kernel::one_more_asked(caller())
}
/// The same as `bring`, as an errno or 0. Not inlined, because nearly every call can come here and hardly any does. A `Result` would need a
/// stack here.
#[inline(never)]
pub fn errno_of_bringing(asked: u32) -> i32 {
    match kernel::ask_disk(caller(), asked).result() {
        Ok(what) => errno_of_waiting(what),
        Err(RefusalOf::Errno(failure)) => failure.number(),
        // It takes no lock and is there for every call that can say `Needs`.
        Err(
            RefusalOf::Busy
            | RefusalOf::NotHere
            | RefusalOf::Outside
            | RefusalOf::FromPage
            | RefusalOf::Needs,
        ) => core::arch::wasm32::unreachable(),
    }
}
#[inline(always)]
fn errno_of_waiting(what: u64) -> i32 {
    let mut is_again = false;
    loop {
        let stop = match kernel::is_brought(caller(), what).result() {
            Ok(_) => return 0,
            Err(stop) => stop,
        };
        match stop {
            StopOf::NotYet(seen) => {
                let waited = host::wait(seen, f64::INFINITY, false, is_again, Handled::GoesOn);
                if let Err(failure) = waited {
                    return failure.number();
                }
                is_again = true;
            }
            StopOf::Refused(RefusalOf::Busy) => host::wait_for_lock(),
            StopOf::Refused(RefusalOf::Errno(failure)) => return failure.number(),
            _ => core::arch::wasm32::unreachable(),
        }
    }
}
