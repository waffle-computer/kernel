//! `read` and `write`. The kernel moves bytes between a pipe or a file and the Worker's stage, and this moves them between the
//! stage and the program. A long call has several steps. How far it has come is on the program's own stack, which the engine
//! puts aside with everything else while the program waits.
//!
//! What a call has moved stays so. So when a step fails, a call that has moved something ends with that. When a step is not for
//! this module, the import that was there before goes on behind what is moved already.
use crate::messages;
use crate::program::{Pieces, Span};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{Here, errno_of, host};
use abi::Reply;
use abi::layout::{Errno, area, kernel as limits, step, wire};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub safe fn read_nothing(caller: u32, fd: i32, how: u32) -> Reply;
        pub safe fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_read"]
        pub safe fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_write"]
        pub safe fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
    }
}

/// What an `eventfd` takes in one write.
const COUNT_BYTES: u32 = size_of::<u64>() as u32;

/// The longest read that is over after one step, whatever that brings.
pub const READ_AT_ONCE: u32 = area::STAGE_BYTES;
/// The same for a write. A longer one goes out in parts when a pipe has too little room, even if it fits onto the stage.
pub const WRITE_AT_ONCE: u32 = limits::PIPE_BUF as u32;

/// The tries of a call that moves bytes. `is_long` says that it can take several steps.
#[inline(always)]
pub fn tries_for(is_long: bool) -> Tries {
    let length = if is_long { step::MORE } else { step::WHOLE };
    Tries::new(Handled::Restarts).saying(length)
}
/// How a call ended, and how many bytes it has moved by then. Without an end the import that was there before goes on with it.
pub struct Moved {
    pub bytes: u32,
    pub end: Here<()>,
}
impl Moved {
    /// Nothing came of it here, so any other way to make the call can begin anew.
    #[inline(always)]
    fn is_for_others(&self) -> bool {
        self.bytes == 0 && self.end.is_none()
    }
    /// Nobody can read what the call writes.
    #[inline(always)]
    pub fn is_broken(&self) -> bool {
        matches!(self.end, Some(Err(failure)) if failure.is(Errno::EPIPE))
    }
}
/// Tells the program what came of its call. When that isn't over, the import that was there before goes on behind what is moved
/// already.
#[inline(always)]
fn settle(
    call: Call,
    fd: i32,
    out: Span,
    mut tries: Tries,
    moved: Moved,
    make: impl FnOnce() -> i32,
) -> Done {
    let bytes = moved.bytes;
    tries.spend(bytes);
    let Some(end) = moved.end else {
        tries.hand_over(bytes, fd);
        return elsewhere(call, 0, 0, make);
    };
    let errno = if bytes > 0 {
        wire::SUCCESS
    } else {
        errno_of(end)
    };
    if errno == wire::SUCCESS {
        out.put_word::<0>(bytes);
    }
    // The handlers that `finish` runs make calls of their own.
    drop(tries);
    finish(call, 0, errno)
}
/// Where the count goes, the list and how much is in it. With nothing to move there is still a descriptor to look at, so that is
/// for the import that was there before.
#[inline(always)]
fn begin(pieces: u32, count: u32, out: u32) -> Option<(Span, Pieces, u32)> {
    turns(0);
    let out = Span::of(out, size_of::<u32>() as u32)?;
    let (pieces, total) = Pieces::of(pieces, count)?;
    if total > 0 {
        Some((out, pieces, total))
    } else {
        None
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_read")]
pub extern "C" fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let make = || slow::fd_read(fd, pieces, count, out);
    let Some((out_there, list, total)) = begin(pieces, count, out) else {
        return read_nothing(fd, pieces, count, out);
    };
    let mut tries = tries_for(total > READ_AT_ONCE);
    let mut moved = read_pieces(&mut tries, list, total, EndsWith::Less, |_, wanted, how| {
        kernel::read(caller(), fd, wanted, how)
    });
    if moved.is_for_others() {
        tries.let_go();
        moved = messages::moved(messages::read_one(fd, pieces, count));
    }
    settle(Call::Read, fd, out_there, tries, moved, make)
}
/// What is left of a read that has nothing to move, or that this module can't make. `read` for no bytes asks the file all the same,
/// and it has one piece. `readv` for nothing asks nobody.
#[inline(never)]
fn read_nothing(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let make = || slow::fd_read(fd, pieces, count, out);
    let places = Span::of(out, size_of::<u32>() as u32).zip(Pieces::of(pieces, count));
    let Some((out_there, (_, 0))) = places.filter(|_| count == 1) else {
        return elsewhere(Call::Read, 0, 0, make);
    };
    let mut tries = tries_for(false);
    let end = loop {
        match tries.after(kernel::read_nothing(caller(), fd, tries.how())) {
            Tried::Done(_) => break Some(Ok(())),
            Tried::Again => {}
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        }
    };
    settle(
        Call::Read,
        fd,
        out_there,
        tries,
        Moved { bytes: 0, end },
        make,
    )
}
/// When a read is over that has not filled everything yet.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum EndsWith {
    /// A step has brought less than it could.
    Less,
    /// A step has brought nothing.
    Nothing,
}
/// `read` makes a step of the call: it hears how much is done, how much is still wanted, and what the try says about itself.
#[inline(always)]
pub fn read_pieces(
    tries: &mut Tries,
    mut pieces: Pieces,
    total: u32,
    ends_with: EndsWith,
    mut read: impl FnMut(u32, u32, u32) -> Reply,
) -> Moved {
    let mut done = 0;
    let end = loop {
        let wanted = total - done;
        let came = match tries.after(read(done, wanted, tries.how())) {
            Tried::Done(came) => came,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        let placed = pieces.scatter(came);
        done += placed;
        if placed < came {
            // Another thread has changed the list. What had no place is lost, and the call says so if nothing had one.
            break Some(Err(Errno::EFAULT.into()));
        }
        let is_less = came < wanted.min(area::STAGE_BYTES);
        let is_end = came == 0 || is_less && ends_with == EndsWith::Less;
        if is_end || done == total {
            break Some(Ok(()));
        }
        tries.has_done_a_part(done);
    };
    Moved { bytes: done, end }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_write")]
pub extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let make = || slow::fd_write(fd, pieces, count, out);
    let Some((out_there, list, total)) = begin(pieces, count, out) else {
        return elsewhere(Call::Write, 0, 0, make);
    };
    let mut tries = tries_for(total > WRITE_AT_ONCE);
    let mut moved = write_pieces(&mut tries, fd, list, total);
    if moved.is_for_others() {
        tries.let_go();
        moved = messages::moved(messages::write_one(fd, pieces, count));
    }
    if moved.is_broken() {
        // The handler makes calls of its own, and it may jump away.
        tries.let_go();
        moved.end = Some(host::broken_pipe());
    }
    settle(Call::Write, fd, out_there, tries, moved, make)
}
/// A write goes on until everything is out. Up to `PIPE_BUF` bytes go out together, however many pieces they are in.
#[inline(always)]
pub fn write_pieces(tries: &mut Tries, fd: i32, mut pieces: Pieces, total: u32) -> Moved {
    let mut done = 0;
    let end = loop {
        // Others use the stage while this one waits, so the bytes go there each time.
        let mut ahead = pieces;
        let left = total - done;
        let staged = ahead.gather(left.min(area::STAGE_BYTES));
        if staged == 0 && total > 0 {
            break if done == 0 { None } else { Some(Ok(())) };
        }
        let wanted = if staged == area::STAGE_BYTES {
            left
        } else {
            staged
        };
        let split = if staged == COUNT_BYTES && !pieces.begin_with(staged) {
            step::SPLIT
        } else {
            0
        };
        let how = tries.how() | split;
        let gone = match tries.after(kernel::write(caller(), fd, wanted, how)) {
            Tried::Done(gone) => gone,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        if gone == staged {
            pieces = ahead;
        } else {
            pieces.skip(gone);
        }
        done += gone;
        if done == total {
            break Some(Ok(()));
        }
        tries.has_done_a_part(done);
    };
    Moved { bytes: done, end }
}
