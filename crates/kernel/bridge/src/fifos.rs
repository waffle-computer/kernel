//! What an `open` still has to do when it has opened something: on a FIFO it waits until somebody has opened the other end, and
//! `O_TRUNC` takes a long file away in several steps.
use crate::or_negative;
use crate::positions;
use crate::turns::caller;
use crate::waits::{Handled, Tries};
use abi::layout::step;
use abi::{Answer, Failure, Opened, RefusalOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn finish_open(caller: u32, closes_with_exec: u32) -> Reply;
    }
}

/// The descriptor that the program gets, once nothing is left to do. `None` when the file has to be opened once more, because a
/// handler ran while this waited.
///
/// It is called in a loop and doesn't get the `open` itself, which would be too large to come into the loop, and need a stack.
#[inline(always)]
pub fn whole(opened: Result<u32, Failure>) -> Option<Result<u32, Failure>> {
    let opened = match opened {
        Ok(opened) => Opened::from_small(opened),
        Err(failure) => return Some(Err(failure)),
    };
    let closes_with_exec = match opened {
        Opened::At(fd) => return Some(Ok(fd)),
        Opened::TooLong(fd) => {
            positions::empty(fd as i32);
            return Some(Ok(fd));
        }
        Opened::Half { closes_with_exec } => closes_with_exec,
    };
    match finish(closes_with_exec as u32).result() {
        Ok(fd) => Some(Ok(fd)),
        Err(RefusalOf::Errno(failure)) => Some(Err(failure)),
        Err(RefusalOf::NotHere) => None,
        // `finish` waits for all of these itself.
        Err(RefusalOf::Busy | RefusalOf::FromPage | RefusalOf::Needs) => None,
    }
}
/// The thread keeps the open file, so it lets go of that when this ends without a descriptor. `NotHere` when a handler already has.
#[inline(never)]
fn finish(closes_with_exec: u32) -> Answer {
    let tries = Tries::new(Handled::Restarts).saying(step::MORE);
    let met = tries.until_over(|_| kernel::finish_open(caller(), closes_with_exec));
    met.map_or(Answer::from(RefusalOf::NotHere), |met| {
        Answer::from_number(or_negative(met))
    })
}
