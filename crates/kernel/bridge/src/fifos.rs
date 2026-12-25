//! The second half of an `open` that is on a FIFO: it waits until somebody has opened the other end.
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
        pub safe fn finish_open(caller: u32, closes_with_exec: bool) -> Reply;
    }
}

/// The descriptor that the program gets, as the small number of an [`Opened`]. `open` opens the file, and does so once more when a
/// handler ran while this waited.
#[inline(always)]
pub fn whole(mut open: impl FnMut() -> Here<u32>) -> Here<u32> {
    loop {
        let opened = open()?;
        let Some(closes_with_exec) = opened.ok().and_then(Opened::half) else {
            return Some(opened);
        };
        match finish(closes_with_exec).result() {
            Ok(fd) => return Some(Ok(fd)),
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
