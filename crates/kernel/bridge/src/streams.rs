//! `read` and `write`. The kernel moves bytes between a pipe or a file and the Worker's stage, and this moves them between the
//! stage and the program. A long call has several steps. How far it has come is on the program's own stack, which the engine
//! puts aside with everything else while the program waits.
//!
//! What a call has moved stays so. So when a step fails, a call that has moved something ends with that. When a step is not for
//! this module, the import that was there before goes on behind what is moved already.
use crate::messages;
use crate::program::{Lent, Pieces, Shown, Span};
use crate::saves::errno_of_saving;
use crate::turns::{Call, Done, begins_anew, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries, let_go_of_files};
use crate::{Here, again, errno_of, homes, host, once_free, once_free_long, resizes};
use abi::layout::{Errno, answer, area, kernel as limits, moved, step, wire};
use abi::{Answer, IS_FILE, Reply, TO_SAVE};

#[cfg(not(feature = "lane"))]
mod transfers;

mod kernel {
    use abi::{Answer, LongAnswer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub safe fn finish_read(caller: u32, fd: i32, tail: u32, bytes: u32, how: u32) -> Answer;
        pub safe fn take_block(
            caller: u32,
            fd: i32,
            bytes: u32,
            how: u32,
            for_sockets: bool,
        ) -> Reply;
        pub safe fn finish_write(caller: u32, fd: i32, block: u32, bytes: u32, how: u32) -> Answer;
        pub safe fn read_nothing(caller: u32, fd: i32, is_list: bool, how: u32) -> Reply;
        pub safe fn write_nothing(
            caller: u32,
            fd: i32,
            place: f64,
            is_list: bool,
            how: u32,
        ) -> Reply;
        pub safe fn write(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn rest(caller: u32) -> LongAnswer;
        pub safe fn rest_at(caller: u32) -> f64;
        pub safe fn leave_position(caller: u32, fd: i32, whole: f64, end: f64, how: u32) -> Answer;
        pub safe fn written(caller: u32, fd: i32, how: u32) -> LongAnswer;
        pub safe fn leave_written(caller: u32, opened: u64, whole: f64, end: f64) -> Answer;
        pub safe fn read_at(caller: u32, fd: i32, position: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn take_pages(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn write_pages(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn give_pages_back(caller: u32) -> Answer;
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

/// What an `eventfd` takes in one write.
const COUNT_BYTES: u32 = size_of::<u64>() as u32;

/// The longest read that is over after one step, whatever that brings.
pub const READ_AT_ONCE: u32 = area::STAGE_BYTES;
/// The same for a write. A longer one goes out in parts when a pipe has too little room, even if it fits onto the stage.
pub const WRITE_AT_ONCE: u32 = limits::PIPE_BUF as u32;
/// Whether a read may copy its bytes straight from their pipe, see `take_shown`. Behind a lane it may not: the scripts of the program
/// have the window, and can look into it whenever they like. A write could, but goes the same way as a read there.
const COPIES_IN_PLACE: bool = !cfg!(feature = "lane");

/// The tries of a call that moves bytes. `is_long` says that it can take several steps.
#[inline(always)]
pub fn tries_for(is_long: bool) -> Tries {
    let length = if is_long { step::MORE } else { step::WHOLE };
    Tries::new(Handled::Restarts).saying(length)
}
/// The same for a read. When it has room for more than the stage holds, the kernel may show where the bytes are.
#[inline(always)]
pub fn tries_to_read(pieces: &Pieces, total: u32) -> Tries {
    let is_long = total > READ_AT_ONCE;
    let tries = tries_for(is_long);
    if COPIES_IN_PLACE && is_long && pieces.are_long(total) {
        tries.saying(step::IN_PLACE)
    } else {
        tries
    }
}
/// How a call ended, and how many bytes it has moved by then. Without an end the import that was there before goes on with it.
pub struct Moved {
    pub bytes: u32,
    pub end: Here<()>,
    /// The program hears of the bytes only once the disk has them.
    pub has_to_save: bool,
}
impl Moved {
    /// Otherwise nothing came of it here, so any other way to make the call can begin anew.
    #[inline(always)]
    fn has_begun(&self) -> bool {
        self.bytes > 0 || self.end.is_some()
    }
    /// A stream step found a datagram socket before moving anything.
    #[inline(always)]
    fn needs_datagram(&self) -> bool {
        self.bytes == 0 && matches!(self.end, Some(Err(failure)) if failure.is(Errno::EPROTOTYPE))
    }
    /// Nobody can read what the call writes.
    #[inline(always)]
    pub fn is_broken(&self) -> bool {
        matches!(self.end, Some(Err(failure)) if failure.is(Errno::EPIPE))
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
/// Where the count goes, the list and how much is in it. With nothing to move there is still a descriptor to look at.
#[inline(always)]
fn begin(pieces: u32, count: u32, out: u32) -> Result<(Span, Pieces, u32), Errno> {
    turns(0);
    let (pieces, total) = Pieces::of(pieces, count)?;
    let out = Span::of(out, size_of::<u32>() as u32).ok_or(Errno::EFAULT)?;
    Ok((out, pieces, total))
}
/// The same for a call with a place, which can't be before the start of the file.
#[inline(always)]
fn begin_at(
    position: i64,
    pieces: u32,
    count: u32,
    out: u32,
) -> Result<(Span, Pieces, u32), Errno> {
    if position < 0 {
        return Err(Errno::EINVAL);
    }
    begin(pieces, count, out)
}
/// A call that has nothing to move, and asks the file all the same. `read` and `write` have one piece for that. A list with none or
/// several asks less.
#[inline(always)]
fn move_nothing(tries: &mut Tries, ask: impl Fn(u32) -> Reply) -> Moved {
    let end = loop {
        match tries.after(ask(tries.how())) {
            Tried::Done(_) => break Some(Ok(())),
            Tried::Again => {}
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        }
    };
    Moved {
        bytes: 0,
        end,
        has_to_save: false,
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_read")]
pub extern "C" fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let make = || slow::fd_read(fd, pieces, count, out);
    let (out_there, list, total) = match begin(pieces, count, out) {
        Ok(begun) => begun,
        Err(errno) => return finish(Call::Read, 0, errno as i32),
    };
    if total == 0 {
        return read_nothing(fd, pieces, count, out);
    }
    let mut tries = tries_to_read(&list, total).behind(again::done_before().unwrap_or(0));
    let mut taken: Option<Taken> = None;
    let moved = read_pieces(
        &mut tries,
        Some(fd),
        list,
        total,
        EndsWith::Less,
        |done, wanted, how| {
            if let Some(taken) = taken {
                return taken.read(fd, done, how);
            }
            let reply = homes::reading(how, || kernel::read(caller(), fd, wanted, how));
            let reply = crate::onward::on_file(fd, reply);
            if done == 0 && (wanted > area::STAGE_BYTES || needs_more(reply)) {
                taken = Taken::by(reply);
            }
            reply
        },
    );
    if moved.needs_datagram() {
        drop(tries);
        return read_datagram(fd, pieces, count, out);
    }
    let Some(taken) = taken else {
        return settle(Call::Read, fd, out_there, tries, moved, make);
    };
    settle_taken(Call::Read, fd, out_there, tries, moved, taken, |at| {
        slow::fd_pread(fd, pieces, count, at, out)
    })
}
/// A socket for datagrams says at the first try that it is one. All of this is apart, because every other read would pay for it.
/// Each time a handler replaces the socket during the wait, [`fd_read`] runs once more inside this, on the program's own stack.
#[cold]
#[inline(never)]
fn read_datagram(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let (out_there, list, total) = match begin(pieces, count, out) {
        Ok(begun) => begun,
        Err(errno) => return finish(Call::Read, 0, errno as i32),
    };
    let Some(moved) = messages::read_one(fd, list, total) else {
        // A handler put something else in the place of the socket before a datagram came.
        return fd_read(fd, pieces, count, out);
    };
    let tries = tries_for(total > READ_AT_ONCE);
    settle(Call::Read, fd, out_there, tries, moved, || {
        slow::fd_read(fd, pieces, count, out)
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
/// A read that has nothing to move. It gets the numbers of the program, because a closure would lie on a stack in memory here.
#[inline(never)]
fn read_nothing(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let Some(out_there) = Span::of(out, size_of::<u32>() as u32) else {
        return finish(Call::Read, 0, Errno::EFAULT as i32);
    };
    let mut tries = tries_for(false);
    let moved = move_nothing(&mut tries, |how| {
        crate::onward::on_file(fd, kernel::read_nothing(caller(), fd, count != 1, how))
    });
    settle(Call::Read, fd, out_there, tries, moved, || {
        slow::fd_read(fd, pieces, count, out)
    })
}
/// What the first step of a long read or write of a file has taken for the whole call. The position of the file is behind it.
#[derive(Clone, Copy)]
struct Taken {
    at: f64,
    bytes: u32,
    /// The open file of a write. It keeps no hold on that while a handler runs, which may put something else at the descriptor.
    written: Option<u64>,
}
impl Taken {
    /// What the first step has taken that was answered like this. Nothing when it was no file that it read.
    #[inline(always)]
    fn by(first: Reply) -> Option<Taken> {
        let came = first.result().ok()?;
        if came == area::STAGE_BYTES || needs_more(first) {
            taken_with(came & !moved::NEEDS_MORE)
        } else {
            None
        }
    }
    /// The next step, when so many bytes are done.
    #[inline(always)]
    fn read(self, fd: i32, done: u32, how: u32) -> Reply {
        match self.bytes - done {
            0 => Reply::with(Answer::DONE, 0),
            left => homes::reading(how, || {
                kernel::read_at(caller(), fd, self.at + done as f64, left, how)
            }),
        }
    }
    /// The call is over, after so many bytes.
    #[inline(always)]
    fn end(self, fd: i32, bytes: u32, how: u32) {
        if bytes == self.bytes {
            return;
        }
        let whole = self.at + self.bytes as f64;
        let end = self.at + bytes as f64;
        // Where the file is gone, there is no position either.
        let _ = once_free(|| match self.written {
            Some(opened) => kernel::leave_written(caller(), opened, whole, end),
            None => kernel::leave_position(caller(), fd, whole, end, how),
        });
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_pread")]
pub extern "C" fn fd_pread(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> Done {
    let make = || slow::fd_pread(fd, pieces, count, position, out);
    let (out_there, list, total) = match begin_at(position, pieces, count, out) {
        Ok(begun) => begun,
        Err(errno) => return finish(Call::ReadAt, 0, errno as i32),
    };
    let mut tries = tries_at_place(total);
    let from = position as f64;
    let moved = read_pieces(
        &mut tries,
        None,
        list,
        total,
        EndsWith::Less,
        |done, wanted, how| {
            let reply = homes::reading(how, || {
                kernel::read_at(caller(), fd, from + done as f64, wanted, how)
            });
            crate::onward::on_file(fd, reply)
        },
    );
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
/// Whether a step has brought less than it could, and yet the read is not over.
#[inline(always)]
fn needs_more(step: Reply) -> bool {
    step.words().1 & moved::NEEDS_MORE != 0
}
/// When a read is over that has not filled everything yet.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum EndsWith {
    /// A step has brought less than it could.
    Less,
    /// A step has brought nothing.
    Nothing,
}
/// `read` makes a step of the call: it hears how much is done, how much is still wanted, and what the try says about itself. One for
/// `stream` may show where the bytes are.
#[inline(always)]
pub fn read_pieces(
    tries: &mut Tries,
    stream: Option<i32>,
    mut pieces: Pieces,
    total: u32,
    ends_with: EndsWith,
    mut read: impl FnMut(u32, u32, u32) -> Reply,
) -> Moved {
    let mut done = tries.paid();
    pieces.skip(done);
    // What a list of several pieces has got over the stage. After a step that has shown its bytes such a call is over.
    let mut brought = Span::NONE;
    let end = loop {
        let wanted = total - done;
        let reply = read(done, wanted, tries.how() | step::REPORT_FILES);
        #[cfg(not(feature = "lane"))]
        if ends_with == EndsWith::Nothing
            && let Some(fd) = stream
            && let Some(end) = transfers::continue_in_host(
                tries,
                Stream {
                    fd,
                    is_socket: true,
                },
                &mut pieces,
                &mut done,
                wanted,
                reply,
            )
        {
            if end {
                break Some(Ok(()));
            }
            continue;
        }
        let came = match tries.after(reply) {
            Tried::Done(came) => came,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        let needs_more = came & moved::NEEDS_MORE != 0;
        let ends_message = came & moved::END_MESSAGE != 0;
        let came = came & !(moved::NEEDS_MORE | moved::END_MESSAGE);
        tries.has_files(ends_message);
        let put = put_down(stream, &mut pieces, &mut brought, came, tries.how());
        let Some(placed) = put else {
            tries.over_the_stage();
            continue;
        };
        done += placed;
        if placed < came {
            // Another thread has changed the list, or the bytes went over it. What had no place is lost unless it is still in its
            // pipe, and the call says so if nothing had one.
            if needs_more {
                tries.has_kept_file();
            }
            break Some(Err(Errno::EFAULT.into()));
        }
        // As on Linux, also for one that waits for everything. The next step would write over the numbers of the files.
        if ends_message {
            break Some(Ok(()));
        }
        if needs_more {
            if tries.hands_on(done) {
                break Some(Ok(()));
            }
            // It waits next, and that gives others their turn.
            tries.has_done_a_part(done);
            continue;
        }
        // A step that shows its bytes has all that there were.
        let is_less = came < wanted && came != area::STAGE_BYTES;
        let is_end = came == 0 || is_less && ends_with == EndsWith::Less;
        if is_end || done == total {
            break Some(Ok(()));
        }
        // Any other read ends with its part where it would wait.
        if ends_with == EndsWith::Nothing && tries.hands_on(done) {
            break Some(Ok(()));
        }
        tries.has_done_a_part(done);
    };
    Moved {
        bytes: done,
        end,
        has_to_save: false,
    }
}
/// Puts what a step has brought where the list says. Answers how many bytes had a place, or nothing when they have to come over the
/// stage.
#[inline(always)]
fn put_down(
    stream: Option<i32>,
    pieces: &mut Pieces,
    brought: &mut Span,
    came: u32,
    how: u32,
) -> Option<u32> {
    let Some(fd) = stream.filter(|_| COPIES_IN_PLACE) else {
        return Some(pieces.scatter(came));
    };
    if came > area::STAGE_BYTES {
        return take_shown(fd, pieces, *brought, came, how);
    }
    Some(pieces.scatter_beside(brought, came))
}
/// The kernel has shown more bytes than the stage holds, and they are still in their pipe. JavaScript copies them from there while
/// nobody has the lock, and then they go out of the pipe. `how` is what the step has said about itself. With that the kernel finds the
/// same pipe again, also when the call began to wait beside other threads and one of them has put another file at the descriptor.
///
/// When somebody else has read them in the middle of the copy, the pipe may have given its room to others, and the copy may have
/// bytes of those. So nothing of it stays in the program, and what is behind the bytes that the call then brings is 0. Linux leaves that
/// alone, and promises nothing about it.
///
/// Clearing needs the list once more, so no copy may go over the list. And none may go over what the call has brought before, which is
/// its answer if nothing more comes. A handler can change the list while the call waits, so it is looked at here and not when the
/// call begins.
#[inline(always)]
fn take_shown(fd: i32, pieces: &mut Pieces, brought: Span, came: u32, how: u32) -> Option<u32> {
    if pieces.are_over_what_counts(brought, came) {
        return None;
    }
    let to = *pieces;
    let shown = Shown::last();
    let placed = pieces.lift(shown, came);
    let finish = || kernel::finish_read(caller(), fd, shown.tail, placed, how);
    if matches!(once_free(finish), Some(Ok(1))) {
        return Some(placed);
    }
    to.clear(placed);
    *pieces = to;
    None
}
/// What a first step has taken that has moved `moved` bytes. Nothing when the others have no places in a file.
#[inline(always)]
fn taken_with(moved: u32) -> Option<Taken> {
    let rest = once_free_long(|| kernel::rest(caller()))?.ok()?;
    Some(Taken {
        at: kernel::rest_at(caller()) - moved as f64,
        bytes: moved + rest as u32,
        written: None,
    })
}
/// The same for a write to `fd`, whose first half has kept the open file.
#[inline(always)]
fn written_with(fd: i32, moved: u32) -> Option<Taken> {
    let taken = taken_with(moved)?;
    let written = once_free_long(|| kernel::written(caller(), fd, step::AGAIN));
    Some(Taken {
        written: written.and_then(Result::ok),
        ..taken
    })
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_write")]
pub extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> Done {
    let done_before = again::done_before().unwrap_or(0);
    if done_before & TO_SAVE != 0 {
        return save_only(Call::Write, out, done_before);
    }
    let make = || slow::fd_write(fd, pieces, count, out);
    let (out_there, list, total) = match begin(pieces, count, out) {
        Ok(begun) => begun,
        Err(errno) => return finish(Call::Write, 0, errno as i32),
    };
    let mut tries = tries_for(total > WRITE_AT_ONCE).behind(done_before);
    let (mut moved, taken) = if total > 0 {
        write_at_position(&mut tries, fd, list, total)
    } else {
        (write_nothing(&mut tries, fd, AT_POSITION, count), None)
    };
    if let Some(taken) = taken {
        return settle_taken(Call::Write, fd, out_there, tries, moved, taken, |at| {
            slow::fd_pwrite(fd, pieces, count, at, out)
        });
    }
    // A socket for datagrams says at the first try that it is one.
    if moved.needs_datagram() {
        moved = messages::write_one(fd, list, total);
    }
    if moved.is_broken() {
        // The handler makes calls of its own, and it may jump away.
        tries.let_go();
        moved.end = Some(host::broken_pipe());
    }
    settle(Call::Write, fd, out_there, tries, moved, make)
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_pwrite")]
pub extern "C" fn fd_pwrite(fd: i32, pieces: u32, count: u32, position: i64, out: u32) -> Done {
    let done_before = again::done_before().unwrap_or(0);
    if done_before & TO_SAVE != 0 {
        return save_only(Call::WriteAt, out, done_before);
    }
    let make = || slow::fd_pwrite(fd, pieces, count, position, out);
    let (out_there, list, total) = match begin_at(position, pieces, count, out) {
        Ok(begun) => begun,
        Err(errno) => return finish(Call::WriteAt, 0, errno as i32),
    };
    let mut tries = tries_at_place(total).behind(done_before);
    let from = position as f64;
    let moved = if total > 0 {
        write_at(&mut tries, fd, from, list, total)
    } else {
        write_nothing(&mut tries, fd, from, count)
    };
    settle(Call::WriteAt, fd, out_there, tries, moved, make)
}
/// All steps of a write that does not go by the position of the open file.
#[inline(always)]
fn write_at(tries: &mut Tries, fd: i32, from: f64, list: Pieces, total: u32) -> Moved {
    loop {
        if total > area::STAGE_BYTES {
            let (moved, _) = write_long(tries, fd, Some(from), list, total);
            if moved.has_begun() {
                return moved;
            }
        }
        let mut is_file = false;
        let moved = write_pieces(tries, None, list, total, |done, wanted, how| {
            let place = from + done as f64;
            let reply = homes::changing(how, || kernel::write(caller(), fd, place, wanted, how));
            if homes::has_gap(reply) {
                return resizes::write(fd, place, wanted, how, behind(list, done));
            }
            is_file = is_file_by_now(reply);
            crate::onward::on_file(fd, reply)
        });
        if !is_file {
            return moved;
        }
        begins_anew(area::STAGE_BYTES);
    }
}
/// [`write_long`] has found no file, and this step after it has. Another thread has put that there in between, or a handler while
/// the call waited, and so far nothing is written. The call begins anew, and all of it goes to what is there then.
#[inline(always)]
fn is_file_by_now(step: Reply) -> bool {
    let (said, beside) = step.words();
    said.number() == answer::NOT_HERE && beside == IS_FILE
}
/// What is left of the pieces when so many bytes are done.
#[inline(always)]
fn behind(mut pieces: Pieces, done: u32) -> Pieces {
    pieces.skip(done);
    pieces
}
#[inline(always)]
fn write_nothing(tries: &mut Tries, fd: i32, place: f64, count: u32) -> Moved {
    move_nothing(tries, |how| {
        crate::onward::on_file(
            fd,
            kernel::write_nothing(caller(), fd, place, count != 1, how),
        )
    })
}
/// Says to the kernel that the bytes go where the position of the open file is.
const AT_POSITION: f64 = -1.0;
/// All steps of a write at the position of the open file, including any position it has reserved.
#[inline(always)]
fn write_at_position(
    tries: &mut Tries,
    fd: i32,
    pieces: Pieces,
    total: u32,
) -> (Moved, Option<Taken>) {
    let stream = Some(Stream {
        fd,
        is_socket: false,
    });
    loop {
        if total > area::STAGE_BYTES {
            let (moved, taken) = write_long(tries, fd, None, pieces, total);
            if moved.has_begun() {
                return (moved, taken);
            }
        }
        let mut is_file = false;
        let moved = write_pieces(tries, stream, pieces, total, |done, wanted, how| {
            let reply = homes::changing(how, || {
                kernel::write(caller(), fd, AT_POSITION, wanted, how)
            });
            if homes::has_gap(reply) {
                return resizes::write(fd, AT_POSITION, wanted, how, behind(pieces, done));
            }
            is_file = is_file_by_now(reply);
            crate::onward::on_file(fd, reply)
        });
        if !is_file {
            return (moved, None);
        }
        begins_anew(area::STAGE_BYTES);
    }
}

/// More bytes than the stage holds, into a file. The kernel takes pages, JavaScript copies the bytes into them while nobody has the
/// lock, and the kernel puts all of them into the file at once. Whoever writes at the position of the open file moves that in the
/// first step for all of them. Has not begun when it is no file.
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
    // `step::AGAIN` once a step has begun anew. The call may not have waited, so `tries` doesn't say that by itself.
    let mut kept = 0;
    let end = loop {
        let wanted = total - done;
        let at = place.map_or(AT_POSITION, |from| from + done as f64);
        let how = tries.how() | kept;
        let room = match tries.after(kernel::take_pages(caller(), fd, at, wanted, how)) {
            Tried::Done(room) => room,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        let mut ahead = pieces;
        let poured = ahead.pour(room);
        let gone = match put_into_file(tries, fd, at, wanted, pieces) {
            Tried::Done(gone) => gone,
            Tried::Again => continue,
            Tried::Failed(failure) => break Some(Err(failure)),
            Tried::NotHere => break None,
        };
        if poured == 0 {
            // The list changed after validation. We already hold the file, so falling
            // through to a stream write could send bytes to a replacement descriptor.
            break Some(Err(Errno::EFAULT.into()));
        }
        has_to_save |= gone & TO_SAVE != 0;
        let gone = gone & !TO_SAVE;
        if gone == 0 {
            // The pages went to others while it waited for the disk, or somebody has set `O_APPEND` and the copy doesn't fit there.
            // Both halves have to look at the same file next time, also when another one is at the descriptor by then.
            kept = step::AGAIN;
            begins_anew(poured);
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
            && let Some(all) = written_with(fd, gone)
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
    // A handler has put something else at the descriptor, and it is no file. The rest has nowhere to go then.
    let moved = if done > 0 {
        moved.over_with_a_part()
    } else {
        moved
    };
    (moved, taken)
}
/// The second half of a step. The bytes stay in the pages while it waits for the lock. When it has to wait for a part of the file, the
/// pages go back first, because others need them meanwhile. It is done with 0 bytes then, and the step begins anew. They go back too when
/// it fails: the kernel hears nothing of an errno that JavaScript has for the part.
#[inline(always)]
fn put_into_file(tries: &mut Tries, fd: i32, at: f64, wanted: u32, pieces: Pieces) -> Tried {
    loop {
        // The first half has kept the open file.
        let how = tries.how() | step::AGAIN;
        let reply = homes::changing(how, || kernel::write_pages(caller(), fd, at, wanted, how));
        let reply = if homes::has_gap(reply) {
            resizes::write(fd, at, wanted, how, pieces)
        } else {
            reply
        };
        let begins_anew = homes::waits_for_part(reply);
        if begins_anew {
            give_pages_back();
        }
        match tries.after(reply) {
            Tried::Again if begins_anew => return Tried::Done(0),
            Tried::Again => {}
            Tried::Failed(failure) => {
                give_pages_back();
                return Tried::Failed(failure);
            }
            tried => return tried,
        }
    }
}
/// It may have none.
#[cold]
#[inline(never)]
pub fn give_pages_back() {
    let _ = once_free(|| kernel::give_pages_back(caller()));
}
/// Where a write goes that may be to a pipe or a connection. `is_socket` when it may be nothing else.
#[derive(Clone, Copy)]
pub struct Stream {
    pub fd: i32,
    pub is_socket: bool,
}
/// A write goes on until everything is out. Up to `PIPE_BUF` bytes go out together, however many pieces they are in.
///
/// A long step into an empty stream can borrow a block. If the pipe already contains bytes, use the stage
/// until the call has to wait. A promise that has taken on the rest of a piece can finish its short tail too.
#[inline(always)]
pub fn write_pieces(
    tries: &mut Tries,
    stream: Option<Stream>,
    mut pieces: Pieces,
    total: u32,
    mut make: impl FnMut(u32, u32, u32) -> Reply,
) -> Moved {
    let (mut done, mut has_to_save) = (tries.paid(), false);
    pieces.skip(done);
    let stream =
        stream.filter(|_| COPIES_IN_PLACE && total > area::STAGE_BYTES && pieces.are_long(total));
    let mut may_be_empty = true;
    let end = loop {
        let left = total - done;
        if let Some(stream) = stream
            && may_be_empty
            && left > area::STAGE_BYTES
        {
            let reply =
                kernel::take_block(caller(), stream.fd, left, tries.how(), stream.is_socket);
            #[cfg(not(feature = "lane"))]
            match transfers::continue_in_host(tries, stream, &mut pieces, &mut done, left, reply) {
                Some(true) => break Some(Ok(())),
                Some(false) => continue,
                None => {}
            }
            let gone = match through_block(tries, stream, &mut pieces, reply) {
                Tried::Done(gone) => gone,
                Tried::Again => continue,
                Tried::Failed(failure) => break Some(Err(failure)),
                Tried::NotHere => break None,
            };
            may_be_empty = gone > 0;
            done += gone;
            if done == total || gone > 0 && tries.hands_on(done) {
                break Some(Ok(()));
            }
            if gone > 0 {
                tries.has_done_a_part(done);
            }
            continue;
        }
        // Others use the stage while this one waits, so the bytes go there each time.
        let mut ahead = pieces;
        let (staged, first) = ahead.gather_from_first(left.min(area::STAGE_BYTES));
        if staged == 0 && total > 0 {
            // Another thread has changed the list since it was looked at.
            break Some(if done == 0 {
                Err(Errno::EFAULT.into())
            } else {
                Ok(())
            });
        }
        let wanted = if staged == area::STAGE_BYTES {
            left
        } else {
            staged
        };
        let number = if first == COUNT_BYTES { 0 } else { step::SPLIT };
        let gone = match tries.after(make(done, wanted, tries.how() | number)) {
            Tried::Done(gone) => gone,
            Tried::Again => {
                may_be_empty = true;
                continue;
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
        // One that saves hands itself on when all is out.
        if done == total || !has_to_save && tries.hands_on(done) {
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
/// A step of a long write to a pipe that is empty, or will be when it has waited. The kernel lends a block to this Worker, JavaScript
/// copies the bytes into it while nobody has the lock, and then the pipe takes it. Done with 0 when the step has to go over the stage.
#[inline(always)]
fn through_block(tries: &mut Tries, stream: Stream, pieces: &mut Pieces, reply: Reply) -> Tried {
    let fd = stream.fd;
    let lent = tries.after(reply);
    let Tried::Done(room) = lent else {
        return lent;
    };
    if room == 0 {
        return Tried::Done(0);
    }
    if let Some(filled) = publish(fd, pieces, room) {
        return Tried::Done(filled);
    }
    // A writer won the race or the reader left. A call that has not begun must drop the file before it
    // looks up the descriptor again. Otherwise later steps could go back to the old file after a dup.
    if !tries.has_begun() {
        let_go_of_files();
    }
    Tried::Done(0)
}

#[inline(always)]
fn publish(fd: i32, pieces: &mut Pieces, room: u32) -> Option<u32> {
    let mut ahead = *pieces;
    let block = Lent::last();
    let filled = ahead.lower(block, room);
    // The first half has kept the open file.
    let finish = || kernel::finish_write(caller(), fd, block.block, filled, step::AGAIN);
    if matches!(once_free(finish), Some(Ok(1))) {
        *pieces = ahead;
        return Some(filled);
    }
    None
}
