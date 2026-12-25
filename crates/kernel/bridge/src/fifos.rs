//! The second half of an `open` that is on a FIFO: it waits until somebody has opened the other end.
use crate::or_negative;
use crate::turns::caller;
use crate::waits::{Handled, Tries};
use abi::layout::step;
use abi::{Answer, Failure, Opened, RefusalOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn finish_open(caller: u32, closes_with_exec: bool) -> Reply;
    }
}

/// What an `open` has made, once nothing is left to wait for: the small number of an [`Opened`], or why there is none. `None` when the
/// file has to be opened once more, because a handler ran while this waited.
///
/// It is called in a loop and doesn't get the `open` itself, which would be too large to come into the loop, and need a stack.
#[inline(always)]
pub fn whole(opened: Result<u32, Failure>) -> Option<Result<u32, Failure>> {
    let Some(closes_with_exec) = opened.ok().and_then(Opened::half) else {
        return Some(opened);
    };
    match finish(closes_with_exec).result() {
        Ok(fd) => Some(Ok(fd)),
        Err(RefusalOf::Errno(failure)) => Some(Err(failure)),
        Err(RefusalOf::NotHere | RefusalOf::Busy) => None,
        // It has the open file already, so it asks for no name.
        Err(RefusalOf::FromPage | RefusalOf::Needs) => None,
    }
}
/// The thread keeps the open file, so it lets go of that when this ends without a descriptor. `NotHere` when a handler already has.
#[inline(never)]
fn finish(closes_with_exec: bool) -> Answer {
    let tries = Tries::new(Handled::Restarts).saying(step::MORE);
    let met = tries.until_over(|_| kernel::finish_open(caller(), closes_with_exec));
    met.map_or(Answer::from(RefusalOf::NotHere), |met| {
        Answer::from_number(or_negative(met))
    })
}
