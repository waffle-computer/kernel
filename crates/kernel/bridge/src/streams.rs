//! `read` and `write`. The kernel moves bytes between a pipe or a file and the Worker's stage, and this moves them between the
//! stage and the program. A long call has several steps. How far it has come is on the program's own stack, which the engine
//! puts aside with everything else while the program waits.
//!
//! What a call has moved stays so. So when a step fails, a call that has moved something ends with that. When a step is not for
//! this module, the import that was there before goes on behind what is moved already.
use crate::program::{Pieces, Span};
use crate::saves::errno_of_saving;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{Here, again, errno_of, host, once_free, once_free_long};
use abi::layout::{Errno, area, kernel as limits, step, wire};
use abi::{Reply, TO_SAVE};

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
        pub safe fn take_pages(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn write_pages(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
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
    /// The program hears of the bytes only once the disk has them.
    has_to_save: bool,
}
impl Moved {
    #[inline(always)]
    fn has_begun(&self) -> bool {
        self.bytes > 0 || self.end.is_some()
    }
    /// What a call has moved is its answer, also when the rest is not for here. Whoever has taken a place in a file has moved
    /// something. Should there be nothing after all, the program must not take that for the end of the file.
    #[inline(always)]
    fn over_with_a_part(self) -> Moved {
        let otherwise = if self.bytes > 0 {
            Ok(())
        } else {
            Err(Errno::EIO.into())
        };
        Moved {
            end: Some(self.end.unwrap_or(otherwise)),
            ..self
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
    // The handlers that `finish` runs make calls of their own.
    drop(tries);
    let errno = if moved.has_to_save {
        if again::hands_on(bytes | TO_SAVE) {
            return finish(call, 0, Errno::EINTR as i32);
        }
        errno_of_saving()
    } else if bytes > 0 {
        wire::SUCCESS
    } else {
        errno_of(end)
    };
    if errno == wire::SUCCESS {
        out.put_word::<0>(bytes);
    }
    finish(call, 0, errno)
}
/// What is left of a write when the try before this one has written everything, as [`settle`] has handed it on.
#[inline(never)]
fn save_only(call: Call, out: u32, done: u32) -> Done {
    let Some(out) = Span::of(out, size_of::<u32>() as u32) else {
        return finish(call, 0, Errno::EFAULT as i32);
    };
    let errno = errno_of_saving();
    if errno == wire::SUCCESS {
        out.put_word::<0>(done & !TO_SAVE);
    }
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
    let Some(taken) = taken else {
        return settle(Call::Read, fd, out_there, tries, moved, make);
    };
    settle_taken(Call::Read, fd, out_there, tries, moved, taken, |at| {
        slow::fd_pread(fd, pieces, count, at, out)
    })
}
/// As [`settle`]. The import that goes on is told where.
#[inline(always)]
fn settle_taken(
    call: Call,
    fd: i32,
    out: Span,
    tries: Tries,
    moved: Moved,
    taken: Taken,
    make: impl FnOnce(i64) -> i32,
) -> Done {
    // JavaScript makes a call of a lane only when this module is through with it, and then nobody would put the position right.
    let moved = if cfg!(feature = "lane") {
        moved.over_with_a_part()
    } else {
        moved
    };
    if moved.end.is_some() {
        taken.end(fd, moved.bytes, tries.how());
    }
    settle(call, fd, out, tries, moved, || {
        let errno = make(taken.at as i64);
        taken.end(fd, out.word::<0>(), 0);
        errno
    })
}
/// What the first step of a long read or write of a file has taken for the whole call. The position of the file is behind it.
#[derive(Clone, Copy)]
struct Taken {
    at: f64,
    bytes: u32,
}
impl Taken {
    /// The call is over, after so many bytes.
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
    let moved = Moved {
        bytes: done,
        end,
        has_to_save: false,
    };
    (moved, taken)
}
/// What a first step has taken that has moved `moved` bytes. Nothing when the others have no places in a file.
#[inline(always)]
fn taken_with(moved: u32) -> Option<Taken> {
    let rest = once_free_long(|| kernel::rest(caller()))?.ok()?;
    Some(Taken {
        at: kernel::rest_at(caller()) - moved as f64,
        bytes: moved + rest as u32,
    })
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_write")]
pub extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    if let Some(done) = again::done_before() {
        return save_only(Call::Write, out, done);
    }
    let make = || slow::fd_write(fd, pieces, count, out);
    let (out_there, list, total) = match begin(pieces, count, out) {
        Some(Ok(begun)) => begun,
        Some(Err(failure)) => return finish(Call::Write, 0, failure.number()),
        None => return elsewhere(Call::Write, 0, 0, make),
    };
    let mut tries = tries_for(total > WRITE_AT_ONCE);
    if total > area::STAGE_BYTES {
        let (moved, taken) = write_long(&mut tries, fd, None, list, total);
        if let Some(taken) = taken {
            return settle_taken(Call::Write, fd, out_there, tries, moved, taken, |at| {
                slow::fd_pwrite(fd, pieces, count, at, out)
            });
        }
        if moved.has_begun() {
            return settle(Call::Write, fd, out_there, tries, moved, make);
        }
    }
    let moved = write_pieces(&mut tries, list, total, |_, wanted, how| {
        kernel::write(caller(), fd, AT_POSITION, wanted, how)
    });
    settle(Call::Write, fd, out_there, tries, moved, make)
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_pwrite")]
pub extern "C" fn fd_pwrite(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> Done {
    if let Some(done) = again::done_before() {
        return save_only(Call::WriteAt, out, done);
    }
    let make = || slow::fd_pwrite(fd, pieces, count, position, out);
    let (out_there, list, total) = match begin(pieces, count, out).filter(|_| position >= 0) {
        Some(Ok(begun)) => begun,
        Some(Err(failure)) => return finish(Call::WriteAt, 0, failure.number()),
        None => return elsewhere(Call::WriteAt, 0, 0, make),
    };
    let mut tries = tries_at_place(total);
    let moved = write_at(&mut tries, fd, position as f64, list, total);
    settle(Call::WriteAt, fd, out_there, tries, moved, make)
}
/// All steps of a write that does not go by the position of the open file.
#[inline(always)]
fn write_at(tries: &mut Tries, fd: i32, from: f64, list: Pieces, total: u32) -> Moved {
    if total > area::STAGE_BYTES {
        let (moved, _) = write_long(tries, fd, Some(from), list, total);
        if moved.has_begun() {
            return moved;
        }
    }
    write_pieces(tries, list, total, |done, wanted, how| {
        kernel::write(caller(), fd, from + done as f64, wanted, how)
    })
}
/// Says to the kernel that the bytes go where the position of the open file is.
const AT_POSITION: f64 = -1.0;

/// More bytes than the stage holds, into a file. The kernel takes pages, JavaScript copies the bytes into them while nobody has the
/// lock, and the kernel puts all of them into the file at once. Whoever writes at the position of the open file moves that in the
/// first step for all of them. Has not begun when it is no file, or when there are too few pages.
#[inline(always)]
fn write_long(
    tries: &mut Tries,
    fd: i32,
    mut place: Option<f64>,
    mut pieces: Pieces,
    mut total: u32,
) -> (Moved, Option<Taken>) {
    let (mut done, mut has_to_save) = (0, false);
    let mut taken = None;
    let end = loop {
        let wanted = total - done;
        let at = place.map_or(AT_POSITION, |from| from + done as f64);
        let room = match tries.after(kernel::take_pages(caller(), fd, at, wanted, tries.how())) {
            Tried::Done(room) => room,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        let mut ahead = pieces;
        let poured = ahead.pour(room);
        let gone = match put_into_file(tries, fd, at, wanted) {
            Tried::Done(gone) => gone,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        if poured == 0 {
            // Another thread has changed the list.
            break if done == 0 { None } else { Some(Ok(())) };
        }
        has_to_save |= gone & TO_SAVE != 0;
        let gone = gone & !TO_SAVE;
        if gone == 0 {
            // While it waited for the disk, the pages went to others.
            continue;
        }
        if gone == poured {
            pieces = ahead;
        } else {
            pieces.skip(gone);
        }
        let is_first = done == 0 && place.is_none();
        if is_first
            && gone < total
            && let Some(all) = taken_with(gone)
        {
            place = Some(all.at);
            total = all.bytes;
            taken = Some(all);
        }
        done += gone;
        if done == total {
            break Some(Ok(()));
        }
        tries.goes_on(done);
    };
    let moved = Moved {
        bytes: done,
        end,
        has_to_save,
    };
    (moved, taken)
}
/// The second half of a step. The bytes stay in the pages while it waits for the lock.
#[inline(always)]
fn put_into_file(tries: &mut Tries, fd: i32, at: f64, wanted: u32) -> Tried {
    loop {
        // The first half has kept the open file.
        let how = tries.how() | step::AGAIN;
        let tried = tries.after(kernel::write_pages(caller(), fd, at, wanted, how));
        if !matches!(tried, Tried::Again) {
            return tried;
        }
    }
}
/// A write goes on until everything is out. Up to `PIPE_BUF` bytes go out together, however many pieces they are in.
#[inline(always)]
fn write_pieces(
    tries: &mut Tries,
    mut pieces: Pieces,
    total: u32,
    step: impl Fn(u32, u32, u32) -> Reply,
) -> Moved {
    let (mut done, mut has_to_save) = (0, false);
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
        has_to_save |= gone & TO_SAVE != 0;
        let gone = gone & !TO_SAVE;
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
    Moved {
        bytes: done,
        end,
        has_to_save,
    }
}
