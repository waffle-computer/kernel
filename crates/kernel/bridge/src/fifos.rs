//! The second half of an `open` that is on a FIFO: it waits until somebody has opened the other end.
use crate::turns::caller;
use crate::waits::{Handled, Tries};
use crate::{Here, or_negative};
use abi::layout::step;
use abi::{Answer, NewFd, Opened, RefusalOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn finish_open(caller: u32, closes_with_exec: bool) -> Reply;
    }
}

/// The descriptor that the program gets. `open` opens the file, and does so once more when a handler ran while this waited.
#[inline(always)]
pub fn whole(mut open: impl FnMut() -> Here<u32>) -> Here<NewFd> {
    loop {
        let closes_with_exec = match open()?.map(Opened::from_small) {
            Ok(Opened::Half { closes_with_exec }) => closes_with_exec,
            Ok(Opened::At(new)) => return Some(Ok(new)),
            Err(failure) => return Some(Err(failure)),
        };
        match finish(closes_with_exec).result() {
            Ok(fd) => {
                let is_too_long = false;
                return Some(Ok(NewFd { fd, is_too_long }));
            }
            Err(RefusalOf::Errno(failure)) => return Some(Err(failure)),
            Err(RefusalOf::NotHere | RefusalOf::Busy) => {}
            // It has the open file already, so it asks for no name.
            Err(RefusalOf::FromPage | RefusalOf::Needs) => {}
        }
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
