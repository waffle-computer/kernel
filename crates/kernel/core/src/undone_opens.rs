//! An `open` that has its descriptor already and fails after all, because a later step of `O_TRUNC` does.
use crate::calls::begin;
use abi::layout::Errno;
use abi::{Answer, Refusal};
use ground::ids::Fd;
use ground::lock;

/// Takes `fd` away again when it still names the file that the thread keeps for this call. Another thread may have put its own file
/// there by now, and that one stays. So does what is there when a handler has let go of the file and the thread keeps none: nobody
/// knows then whose it is.
///
/// This is no `close`. The process keeps the ranges that it has locked through other descriptors of the file, as on Linux, where such
/// an `open` never had a descriptor. The open file itself closes when the thread lets go of it.
#[unsafe(no_mangle)]
pub extern "C" fn undo_open(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let place = Fd::from_program(fd).map(|fd| me.place(fd));
    lock::with(&mut outside, me.worker, |locked| {
        let place = place.ok_or(Errno::EBADF)?;
        let named = place.get().map(|descriptor| descriptor.file());
        if let Some(file) = me.thread.uses().get()
            && named == Some(file)
        {
            locked.set(place, None);
            // Never the last one, because the thread has the file too.
            locked.add(file.row().refs(), -1);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
