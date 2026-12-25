//! What an `open` still has to do when it has opened something: on a FIFO it waits until somebody has opened the other end, and
//! `O_TRUNC` takes a long file away in several steps.
use crate::positions;
use crate::turns::caller;
use crate::waits::{Handled, Tries};
use crate::{Here, or_negative};
use abi::layout::step;
use abi::{Answer, Opened, RefusalOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn finish_open(caller: u32, closes_with_exec: u32) -> Reply;
    }
}

/// The descriptor that the program gets. `open` opens the file, and does so once more when a handler ran while this waited.
#[inline(always)]
pub fn whole(mut open: impl FnMut() -> Here<u32>) -> Here<u32> {
    loop {
        let opened = match open()? {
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
            Ok(fd) => return Some(Ok(fd)),
            Err(RefusalOf::Errno(failure)) => return Some(Err(failure)),
            Err(RefusalOf::NotHere) => {}
            // `finish` waits for all of these itself.
            Err(RefusalOf::Busy | RefusalOf::FromPage | RefusalOf::Needs) => {}
        }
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
