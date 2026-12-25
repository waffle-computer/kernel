//! `read` and `write`. The kernel moves bytes between a pipe or a file and the Worker's stage, and this moves them between the
//! stage and the program. A long call has several steps. How far it has come is on the program's own stack, which the engine
//! puts aside with everything else while the program waits.
//!
//! What a call has moved stays so. So when a step fails, a call that has moved something ends with that. When a step is not for
//! this module, the import that was there before goes on behind what is moved already.
use crate::program::{Pieces, Span};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{Here, errno_of, host, once_free, once_free_long};
use abi::Reply;
use abi::layout::{Errno, area, kernel as limits, step, wire};

mod kernel {
    use abi::{Answer, LongAnswer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub safe fn write(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn rest(caller: u32) -> LongAnswer;
        pub safe fn rest_at(caller: u32) -> f64;
        pub safe fn leave_position(caller: u32, fd: i32, whole: f64, end: f64, how: u32) -> Answer;
        pub safe fn read_at(caller: u32, fd: i32, position: f64, bytes: u32, how: u32) -> Reply;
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
        #[link_name = "wasi_snapshot_preview1.fd_pread"]
        pub safe fn fd_pread(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_pwrite"]
        pub safe fn fd_pwrite(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> i32;
    }
}

/// The longest read that is over after one step, whatever that brings.
const READ_AT_ONCE: u32 = area::STAGE_BYTES;
/// The same for a write. A longer one goes out in parts when a pipe has too little room, even if it fits onto the stage.
const WRITE_AT_ONCE: u32 = limits::PIPE_BUF as u32;

/// The tries of a call that moves bytes. `is_long` says that it can take several steps.
#[inline(always)]
fn tries_for(is_long: bool) -> Tries {
    let length = if is_long { step::MORE } else { step::WHOLE };
    Tries::new(Handled::Restarts).saying(length)
}
/// How a call ended, and how many bytes it has moved by then. Without an end the import that was there before goes on with it.
struct Moved {
    bytes: u32,
    end: Here<()>,
}
impl Moved {
    /// What a call has moved is its answer, also when the rest is not for here.
    #[inline(always)]
    fn over_with_a_part(self) -> Moved {
        if self.bytes == 0 {
            return self;
        }
        Moved {
            bytes: self.bytes,
            end: Some(self.end.unwrap_or(Ok(()))),
        }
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
/// for the import that was there before. So is a list that is not in the memory.
#[inline(always)]
fn begin(pieces: u32, count: u32, out: u32) -> Here<(Span, Pieces, u32)> {
    turns(0);
    let Some(out) = Span::of(out, size_of::<u32>() as u32) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    let (pieces, total) = Pieces::of(pieces, count)?;
    if total > 0 {
        Some(Ok((out, pieces, total)))
    } else {
        None
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_read")]
pub extern "C" fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let make = || slow::fd_read(fd, pieces, count, out);
    let (out_there, list, total) = match begin(pieces, count, out) {
        Some(Ok(begun)) => begun,
        Some(Err(failure)) => return finish(Call::Read, 0, failure.number()),
        None => return elsewhere(Call::Read, 0, 0, make),
    };
    let mut tries = tries_for(total > READ_AT_ONCE);
    let (moved, taken) = read_pieces(&mut tries, fd, None, list, total);
    // JavaScript makes a call of a lane only when this module is through with it, and then nobody would put the position right.
    let moved = if cfg!(feature = "lane") {
        moved.over_with_a_part()
    } else {
        moved
    };
    let Some(taken) = taken else {
        return settle(Call::Read, fd, out_there, tries, moved, make);
    };
    if moved.end.is_some() {
        taken.end(fd, moved.bytes, tries.how());
    }
    // What it has taken it has moved, so there it is over in any case.
    if cfg!(feature = "lane") {
        return settle(Call::Read, fd, out_there, tries, moved, make);
    }
    settle(Call::Read, fd, out_there, tries, moved, || {
        let errno = slow::fd_pread(fd, pieces, count, taken.at as i64, out);
        taken.end(fd, out_there.word::<0>(), 0);
        errno
    })
}
/// What the first step of a long read of a file has taken for the whole call. The position of the file is behind it.
#[derive(Clone, Copy)]
struct Taken {
    at: f64,
    bytes: u32,
}
impl Taken {
    /// The read is over, after so many bytes.
    #[inline(always)]
    fn end(self, fd: i32, bytes: u32, how: u32) {
        if bytes == self.bytes {
            return;
        }
        let whole = self.at + self.bytes as f64;
        let end = self.at + bytes as f64;
        // Where the file is gone, there is no position either.
        let _ = once_free(|| kernel::leave_position(caller(), fd, whole, end, how));
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_pread")]
pub extern "C" fn fd_pread(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> Done {
    let make = || slow::fd_pread(fd, pieces, count, position, out);
    let (out_there, list, total) = match begin(pieces, count, out).filter(|_| position >= 0) {
        Some(Ok(begun)) => begun,
        Some(Err(failure)) => return finish(Call::ReadAt, 0, failure.number()),
        None => return elsewhere(Call::ReadAt, 0, 0, make),
    };
    let mut tries = tries_at_place(total);
    let from = position as f64;
    let (moved, _) = read_pieces(&mut tries, fd, Some(from), list, total);
    settle(Call::ReadAt, fd, out_there, tries, moved, make)
}
/// A file never lets anybody wait for long, so no handler cuts these short.
#[inline(always)]
fn tries_at_place(total: u32) -> Tries {
    let length = if total > area::STAGE_BYTES {
        step::MORE
    } else {
        step::WHOLE
    };
    Tries::new(Handled::GoesOn).saying(length)
}
/// From `place` on, or without one where the position of the open file is.
#[inline(always)]
fn read_pieces(
    tries: &mut Tries,
    fd: i32,
    mut place: Option<f64>,
    mut pieces: Pieces,
    mut total: u32,
) -> (Moved, Option<Taken>) {
    let mut done = 0;
    let mut taken = None;
    let end = loop {
        let wanted = total - done;
        let how = tries.how();
        let reply = match place {
            Some(from) => kernel::read_at(caller(), fd, from + done as f64, wanted, how),
            None => kernel::read(caller(), fd, wanted, how),
        };
        let came = match tries.after(reply) {
            Tried::Done(came) => came,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        let is_first = done == 0 && place.is_none();
        if is_first
            && came == area::STAGE_BYTES
            && total > came
            && let Some(all) = taken_with(came)
        {
            place = Some(all.at);
            total = all.bytes;
            taken = Some(all);
        }
        let placed = pieces.scatter(came);
        done += placed;
        if placed < came {
            // Another thread has changed the list. What had no place is lost, and the call says so if nothing had one.
            break Some(Err(Errno::EFAULT.into()));
        }
        if came < wanted.min(area::STAGE_BYTES) || done == total {
            break Some(Ok(()));
        }
        tries.has_done_a_part(done);
    };
    (Moved { bytes: done, end }, taken)
}
/// What a first step has taken that has brought `came` bytes. Nothing when it was no file that it read.
#[inline(always)]
fn taken_with(came: u32) -> Option<Taken> {
    let rest = once_free_long(|| kernel::rest(caller()))?.ok()?;
    Some(Taken {
        at: kernel::rest_at(caller()) - came as f64,
        bytes: came + rest as u32,
    })
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_write")]
pub extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let make = || slow::fd_write(fd, pieces, count, out);
    let (out_there, list, total) = match begin(pieces, count, out) {
        Some(Ok(begun)) => begun,
        Some(Err(failure)) => return finish(Call::Write, 0, failure.number()),
        None => return elsewhere(Call::Write, 0, 0, make),
    };
    let mut tries = tries_for(total > WRITE_AT_ONCE);
    let moved = write_pieces(&mut tries, list, total, |_, wanted, how| {
        kernel::write(caller(), fd, AT_POSITION, wanted, how)
    });
    settle(Call::Write, fd, out_there, tries, moved, make)
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_pwrite")]
pub extern "C" fn fd_pwrite(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> Done {
    let make = || slow::fd_pwrite(fd, pieces, count, position, out);
    let (out_there, list, total) = match begin(pieces, count, out).filter(|_| position >= 0) {
        Some(Ok(begun)) => begun,
        Some(Err(failure)) => return finish(Call::WriteAt, 0, failure.number()),
        None => return elsewhere(Call::WriteAt, 0, 0, make),
    };
    let mut tries = tries_at_place(total);
    let from = position as f64;
    let moved = write_pieces(&mut tries, list, total, |done, wanted, how| {
        kernel::write(caller(), fd, from + done as f64, wanted, how)
    });
    settle(Call::WriteAt, fd, out_there, tries, moved, make)
}
/// Says to the kernel that the bytes go where the position of the open file is.
const AT_POSITION: f64 = -1.0;

/// A write goes on until everything is out. Up to `PIPE_BUF` bytes go out together, however many pieces they are in.
#[inline(always)]
fn write_pieces(
    tries: &mut Tries,
    mut pieces: Pieces,
    total: u32,
    step: impl Fn(u32, u32, u32) -> Reply,
) -> Moved {
    let mut done = 0;
    let end = loop {
        // Others use the stage while this one waits, so the bytes go there each time.
        let mut ahead = pieces;
        let left = total - done;
        let staged = ahead.gather(left.min(area::STAGE_BYTES));
        if staged == 0 {
            break if done == 0 { None } else { Some(Ok(())) };
        }
        let wanted = if staged == area::STAGE_BYTES {
            left
        } else {
            staged
        };
        let gone = match tries.after(step(done, wanted, tries.how())) {
            Tried::Done(gone) => gone,
            Tried::Again => continue,
            Tried::Failed(failure) if failure.is(Errno::EPIPE) => {
                // The handler makes calls of its own, and it may jump away.
                tries.let_go();
                break Some(host::broken_pipe());
            }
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
