//! `send` and `recv` with all that belongs to them. The bytes of a connection go the way of `read` and `write`. A datagram arrives
//! as a whole or not at all, so its steps change nothing that anybody sees before the last one.
use crate::passing::{Array, Files};
use crate::program::{LONGEST_CALL, Pieces, Span};
use crate::sockets::{NamePlace, no_place, socket_type, staged_address};
use crate::streams::{
    EndsWith, Moved, READ_AT_ONCE, Stream, WRITE_AT_ONCE, read_pieces, tries_for, tries_to_read,
    write_pieces,
};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Tried, let_go_of_files};
use crate::{Here, again, host, once_free};
use abi::layout::{Errno, SocketType, answer, area, feature, message, step, wire};
use abi::{Answer, Failure, RefusalOf, Reply};

#[cfg(not(feature = "lane"))]
pub(super) use kernel::peek;

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn address(caller: u32, bytes: u32) -> Answer;
        pub safe fn own_address(caller: u32, form: i32, port: u32) -> Answer;
        pub safe fn send(caller: u32, fd: i32, bytes: u32, how: u32, to: u32) -> Reply;
        pub safe fn receive(caller: u32, fd: i32, bytes: u32, how: u32, from: u32) -> Reply;
        pub safe fn peek(caller: u32, fd: i32, bytes: u32, how: u32, from: u32) -> Reply;
        pub safe fn push(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_net.send"]
        pub safe fn send(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> i32;
        #[link_name = "runtime_net.sendto"]
        pub safe fn sendto(
            fd: i32,
            at: u32,
            bytes: u32,
            flags: i32,
            to: u32,
            to_bytes: u32,
            out: u32,
        ) -> i32;
        #[link_name = "runtime_net.sendmsg"]
        pub safe fn sendmsg(
            fd: i32,
            at: u32,
            bytes: u32,
            flags: i32,
            to: u32,
            to_bytes: u32,
            fds: u32,
            count: u32,
            out: u32,
        ) -> i32;
        #[link_name = "runtime_net.recv"]
        pub safe fn recv(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> i32;
        #[link_name = "runtime_net.recvfrom"]
        pub safe fn recvfrom(
            fd: i32,
            at: u32,
            bytes: u32,
            flags: i32,
            from: u32,
            from_bytes: u32,
            out: u32,
            out_flags: u32,
        ) -> i32;
        #[link_name = "runtime_net.recvmsg"]
        pub safe fn recvmsg(
            fd: i32,
            at: u32,
            bytes: u32,
            flags: i32,
            from: u32,
            from_bytes: u32,
            fds: u32,
            room: u32,
            out: u32,
            out_flags: u32,
            out_count: u32,
        ) -> i32;
    }
}

const WORD: u32 = size_of::<u32>() as u32;

// Sending

#[unsafe(export_name = "runtime_net.send")]
pub extern "C" fn send(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> Done {
    let sent = send_message(fd, Array::new(at, bytes), flags, 0, 0, Array::EMPTY, out);
    told(Call::Send, sent, || slow::send(fd, at, bytes, flags, out))
}
#[unsafe(export_name = "runtime_net.sendto")]
pub extern "C" fn sendto(
    fd: i32,
    at: u32,
    bytes: u32,
    flags: i32,
    to: u32,
    to_bytes: u32,
    out: u32,
) -> Done {
    let sent = send_message(
        fd,
        Array::new(at, bytes),
        flags,
        to,
        to_bytes,
        Array::EMPTY,
        out,
    );
    told(Call::SendTo, sent, || {
        slow::sendto(fd, at, bytes, flags, to, to_bytes, out)
    })
}
#[unsafe(export_name = "runtime_net.sendmsg")]
pub extern "C" fn sendmsg(
    fd: i32,
    at: u32,
    bytes: u32,
    flags: i32,
    to: u32,
    to_bytes: u32,
    fds: u32,
    count: u32,
    out: u32,
) -> Done {
    let sent = send_message(
        fd,
        Array::new(at, bytes),
        flags,
        to,
        to_bytes,
        Array::new(fds, count),
        out,
    );
    told(Call::SendMessage, sent, || {
        slow::sendmsg(fd, at, bytes, flags, to, to_bytes, fds, count, out)
    })
}
/// Tells the program what came of its call.
#[inline(always)]
fn told(call: Call, came: Answer, make: impl FnOnce() -> i32) -> Done {
    match came.result() {
        Ok(_) => finish(call, 0, wire::SUCCESS),
        Err(RefusalOf::Errno(failure)) => finish(call, 0, failure.number()),
        Err(
            RefusalOf::NotHere
            | RefusalOf::Outside
            | RefusalOf::Busy
            | RefusalOf::FromPage
            | RefusalOf::Needs,
        ) => elsewhere(call, 0, 0, make),
    }
}
#[inline(always)]
fn answer_of(came: Here<u32>) -> Answer {
    let Some(came) = came else {
        return Answer::from_number(answer::NOT_HERE);
    };
    Answer::from_number(came.map_or_else(|failure| -failure.number(), |value| value as i32))
}
/// A socket of the other type replaced this one before the first transfer.
/// The socket call must check the type again before using its flags and address.
#[inline(always)]
fn on_socket(mut call: impl FnMut() -> Here<u32>) -> Answer {
    loop {
        let result = call();
        if !matches!(result, Some(Err(failure)) if failure.is(Errno::EPROTOTYPE)) {
            return answer_of(result);
        }
        // A stream step that found a datagram kept it for a file call.
        let_go_of_files();
    }
}
/// Not inlined, because three calls have it.
#[inline(never)]
fn send_message(
    fd: i32,
    data: Array,
    flags: i32,
    to: u32,
    to_bytes: u32,
    control: Array,
    out: u32,
) -> Answer {
    on_socket(|| send_from(fd, data, flags, to, to_bytes, control, out))
}
#[inline(always)]
fn send_from(
    fd: i32,
    data: Array,
    flags: i32,
    to: u32,
    to_bytes: u32,
    control: Array,
    out: u32,
) -> Here<u32> {
    const KNOWN: i32 = message::DONTWAIT | message::NOSIGNAL;
    turns(0);
    let done = again::done_before();
    let is_stream = match type_of(fd, done)? {
        Ok(kind) => kind == SocketType::Stream as u32,
        Err(failure) => return Some(Err(failure)),
    };
    let (at, bytes) = data.parts();
    let (fds, count) = control.parts();
    let (Some(from), Some(out)) = (Span::of(at, bytes), Span::of(out, WORD)) else {
        return no_place(fd);
    };
    if flags & !KNOWN != 0 {
        return Some(Err(Errno::ENOTSUP.into()));
    }
    let files = match Files::sending(fds, count) {
        Ok(files) => files,
        Err(errno) => return Some(Err(errno.into())),
    };
    let sent = if is_stream {
        send_bytes(fd, from, bytes, flags, done.unwrap_or(0), files)?
    } else {
        // Nobody waits to send one.
        let to = match address_of(to, to_bytes)? {
            Ok(to) => to,
            Err(failure) => return Some(Err(failure)),
        };
        send_one(fd, Pieces::one(from), bytes, to, 0)?.map(|()| bytes)
    };
    Some(sent.map(|sent| {
        if let Some(out) = out.unless_at_zero() {
            out.put_word::<0>(sent);
        }
        0
    }))
}
/// Which type of socket it is. Whoever asks makes the call for that type, and the kernel looks again then. Only a call on a
/// connection has `done` a part, see `again`, and goes on in the open file that it had then.
#[inline(always)]
fn type_of(fd: i32, done: Option<u32>) -> Here<u32> {
    if done.is_some() {
        return Some(Ok(SocketType::Stream as u32));
    }
    socket_type(fd)
}
/// Answers how many have gone. The try before this one has sent `done` of them.
#[inline(always)]
fn send_bytes(fd: i32, from: Span, bytes: u32, flags: i32, done: u32, files: Files) -> Here<u32> {
    let bytes = bytes.min(LONGEST_CALL);
    let mut tries = tries_for(bytes > WRITE_AT_ONCE)
        .saying(late_if(flags & message::DONTWAIT != 0))
        .behind(done);
    // Files have to come into the queue in the same change as the first byte, and only `push` does both. A borrowed block goes into
    // the pipe without it, so such a call goes over the stage.
    let stream = files.is_empty().then_some(Stream {
        fd,
        is_socket: true,
    });
    let moved = write_pieces(
        &mut tries,
        stream,
        Pieces::one(from),
        bytes,
        |done, wanted, how| kernel::push(caller(), fd, wanted, how | files.offer(done)),
    );
    tries.spend(moved.bytes);
    let is_broken = moved.is_broken() && moved.bytes == 0;
    if is_broken && flags & message::NOSIGNAL == 0 {
        // The handler makes calls of its own, and it may jump away.
        tries.let_go();
        return Some(host::broken_pipe().map(|()| 0));
    }
    let Some(end) = moved.end else {
        tries.hand_over(moved.bytes, fd);
        return None;
    };
    Some(ended(moved.bytes, end))
}
/// What a call has moved stays so, and then it did not fail.
#[inline(always)]
fn ended(bytes: u32, end: Result<(), Failure>) -> Result<u32, Failure> {
    if bytes > 0 {
        Ok(bytes)
    } else {
        end.map(|()| 0)
    }
}
#[inline(always)]
fn late_if(may_not_wait: bool) -> u32 {
    if may_not_wait { step::LATE } else { 0 }
}
/// The kernel has read it already, so that the stage is free for the bytes.
#[inline(always)]
fn address_of(at: u32, bytes: u32) -> Here<u32> {
    if bytes == 0 {
        return Some(Ok(TO_PEER));
    }
    let staged = staged_address(at, bytes);
    once_free(|| kernel::address(caller(), staged))
}
/// The datagram goes to the peer of the socket.
const TO_PEER: u32 = u32::MAX;
/// A datagram that needs another step. Behind a lane this try may be one that can't wait, also not for the lock. Then the next one
/// makes the call from its start, because nobody has seen anything of it yet.
#[inline(always)]
fn starts_anew() -> bool {
    again::hands_on(0)
}
#[inline(always)]
fn send_one(fd: i32, mut pieces: Pieces, total: u32, to: u32, saying: u32) -> Here<()> {
    let mut tries = tries_for(total > READ_AT_ONCE).saying(saying);
    let mut done = 0;
    loop {
        let left = total - done;
        let mut ahead = pieces;
        if ahead.gather(left.min(area::STAGE_BYTES)) < left.min(area::STAGE_BYTES) {
            // Another thread has changed the list.
            return Some(Err(Errno::EFAULT.into()));
        }
        match tries.after(kernel::send(caller(), fd, left, tries.how(), to)) {
            Tried::Done(gone) => done += gone,
            Tried::Again => continue,
            Tried::Failed(failure) => return Some(Err(failure)),
            Tried::NotHere => return None,
        }
        if done == total || starts_anew() {
            tries.spend(total);
            return Some(Ok(()));
        }
        pieces = ahead;
        tries.has_done_a_part(done);
    }
}
/// The stream step has already looked up the descriptor. Use its open file and
/// release it at the end, even if the datagram takes only one step.
const KEPT: u32 = step::AGAIN | step::MORE;
#[inline(always)]
fn moved(result: Here<u32>) -> Option<Moved> {
    let (bytes, end) = match result {
        Some(Ok(bytes)) => (bytes, Some(Ok(()))),
        // Running a signal handler releases even a kept file. If it replaced the
        // descriptor, let the original file call start over after the handler.
        Some(Err(error)) if error.is(Errno::ENOTSOCK) || error.is(Errno::EPROTOTYPE) => {
            return None;
        }
        Some(Err(error)) => (0, Some(Err(error))),
        None => (0, None),
    };
    Some(Moved {
        bytes,
        end,
        has_to_save: false,
    })
}
/// Write the caller's list as a single datagram.
#[inline(always)]
pub fn write_one(fd: i32, list: Pieces, total: u32) -> Moved {
    let sent = send_one(fd, list, total, TO_PEER, KEPT);
    moved(sent.map(|result| result.map(|()| total))).unwrap_or(Moved {
        bytes: 0,
        end: None,
        has_to_save: false,
    })
}

// Receiving

#[unsafe(export_name = "runtime_net.recv")]
pub extern "C" fn recv(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> Done {
    let came = receive_message(fd, Array::new(at, bytes), flags, 0, 0, Array::EMPTY, out);
    told(Call::Receive, came, || {
        slow::recv(fd, at, bytes, flags, out)
    })
}
#[unsafe(export_name = "runtime_net.recvfrom")]
pub extern "C" fn recvfrom(
    fd: i32,
    at: u32,
    bytes: u32,
    flags: i32,
    from: u32,
    from_bytes: u32,
    out: u32,
    out_flags: u32,
) -> Done {
    let came = match Span::of(out_flags, WORD) {
        Some(there) => {
            let came = receive_message(
                fd,
                Array::new(at, bytes),
                flags,
                from,
                from_bytes,
                Array::EMPTY,
                out,
            );
            put_flags(there, came);
            came
        }
        None => answer_of(no_place(fd)),
    };
    told(Call::ReceiveFrom, came, || {
        slow::recvfrom(fd, at, bytes, flags, from, from_bytes, out, out_flags)
    })
}
#[unsafe(export_name = "runtime_net.recvmsg")]
pub extern "C" fn recvmsg(
    fd: i32,
    at: u32,
    bytes: u32,
    flags: i32,
    from: u32,
    from_bytes: u32,
    fds: u32,
    room: u32,
    out: u32,
    out_flags: u32,
    out_count: u32,
) -> Done {
    let came = match (Span::of(out_flags, WORD), Span::of(out_count, WORD)) {
        (Some(flags_there), Some(count_there)) => {
            let came = receive_message(
                fd,
                Array::new(at, bytes),
                flags,
                from,
                from_bytes,
                Array::new(fds, room),
                out,
            );
            put_flags(flags_there, came);
            if let (Ok(told), Some(count_there)) = (came.result(), count_there.unless_at_zero()) {
                count_there.put_word::<0>(told >> step::FILES_SHIFT);
            }
            came
        }
        _ => answer_of(no_place(fd)),
    };
    told(Call::ReceiveMessage, came, || {
        slow::recvmsg(
            fd, at, bytes, flags, from, from_bytes, fds, room, out, out_flags, out_count,
        )
    })
}
/// Tells the program about the message that came, when it wants to hear that.
#[inline(always)]
fn put_flags(there: Span, came: Answer) {
    if let (Ok(flags), Some(there)) = (came.result(), there.unless_at_zero()) {
        there.put_word::<0>(flags & (message::CTRUNC | message::TRUNC) as u32);
    }
}
/// Answers the flags of what came, and from `step::FILES_SHIFT` on how many files. Not inlined, because three calls have it.
#[inline(never)]
fn receive_message(
    fd: i32,
    data: Array,
    flags: i32,
    from: u32,
    from_bytes: u32,
    control: Array,
    out: u32,
) -> Answer {
    on_socket(|| receive_to(fd, data, flags, from, from_bytes, control, out))
}
#[inline(always)]
fn receive_to(
    fd: i32,
    data: Array,
    flags: i32,
    from: u32,
    from_bytes: u32,
    control: Array,
    out: u32,
) -> Here<u32> {
    const KNOWN: i32 = message::PEEK
        | message::WAITALL
        | message::TRUNC
        | message::DONTWAIT
        | message::NOSIGNAL
        | message::CLOEXEC;
    turns(0);
    let done = again::done_before();
    let is_stream = match type_of(fd, done)? {
        Ok(kind) => kind == SocketType::Stream as u32,
        Err(failure) => return Some(Err(failure)),
    };
    let (at, bytes) = data.parts();
    let (fds, room) = control.parts();
    let places = (
        Span::of(at, bytes),
        Span::of(out, WORD),
        NamePlace::of(from, from_bytes),
        Files::at(fds, room),
    );
    let (Some(into), Some(out), Some(name), Some(files)) = places else {
        return no_place(fd);
    };
    if flags & !KNOWN != 0 {
        return Some(Err(Errno::ENOTSUP.into()));
    }
    let (told_bytes, told_flags) = if is_stream {
        let came = match receive_bytes(fd, into, bytes, flags, done.unwrap_or(0), files)? {
            Ok(came) => came,
            Err(failure) => return Some(Err(failure)),
        };
        name.put_length(0);
        came
    } else {
        let came = match receive_one(fd, Pieces::one(into), bytes, how_of(flags))? {
            Ok(came) => came,
            Err(failure) => return Some(Err(failure)),
        };
        if came.is_nothing() {
            name.put_length(0);
        } else if name.is_wanted()
            && let Some(Ok(length)) =
                once_free(|| kernel::own_address(caller(), came.form, came.port))
        {
            name.put(length);
        }
        let is_cut = came.length > bytes;
        let told = if flags & message::TRUNC != 0 {
            came.length
        } else {
            came.length.min(bytes)
        };
        (told, if is_cut { message::TRUNC as u32 } else { 0 })
    };
    if let Some(out) = out.unless_at_zero() {
        out.put_word::<0>(told_bytes);
    }
    Some(Ok(told_flags))
}
/// What the flags of a program say to the kernel.
#[inline(always)]
fn how_of(flags: i32) -> u32 {
    let peek = if flags & message::PEEK != 0 {
        step::PEEK
    } else {
        0
    };
    peek | late_if(flags & message::DONTWAIT != 0)
}
/// Answers how many have come, and what there is to tell about the files with them. The try before this one has put down `done` bytes.
#[inline(always)]
fn receive_bytes(
    fd: i32,
    into: Span,
    bytes: u32,
    flags: i32,
    done: u32,
    files: Files,
) -> Here<(u32, u32)> {
    let is_peek = flags & message::PEEK != 0;
    let (ends_with, all) = if flags & message::WAITALL != 0 && !is_peek {
        (EndsWith::Nothing, step::ALL | step::MORE)
    } else {
        (EndsWith::Less, 0)
    };
    let list = Pieces::one(into);
    let mut tries = tries_to_read(&list, bytes)
        .saying(how_of(flags) | all)
        .behind(done);
    let mut last = Reply::with(Answer::DONE, 0);
    let moved = read_pieces(
        &mut tries,
        Some(fd),
        list,
        bytes,
        ends_with,
        |done, wanted, how| {
            last = kernel::peek(caller(), fd, wanted, how | files.room(flags), done);
            last
        },
    );
    // Before anything here can wait: the numbers are in the Worker's area, which other threads use meanwhile.
    let received = files.take(last);
    tries.spend(moved.bytes);
    let Some(end) = moved.end else {
        // Whoever only looks begins anew.
        let done = if is_peek { 0 } else { moved.bytes };
        tries.hand_over(done, fd);
        return None;
    };
    Some(ended(moved.bytes, end).map(|bytes| (bytes, received)))
}
/// A datagram that came.
#[derive(Clone, Copy)]
struct Came {
    /// Of all of it, whatever had room.
    length: u32,
    port: u32,
    /// How the address of the sender is written, for `own_address`.
    form: i32,
}
impl Came {
    /// The socket receives no more. Whoever sends has a port.
    #[inline(always)]
    fn is_nothing(self) -> bool {
        self.port == 0
    }
}
#[inline(always)]
fn receive_one(fd: i32, pieces: Pieces, total: u32, saying: u32) -> Here<Came> {
    const PORT: u32 = feature::DATAGRAM_PORT_BIT as u32;
    const LENGTH: u32 = (1 << PORT) - 1;
    // The kernel has already selected the file, but the host has not waited yet.
    let kept = saying & step::AGAIN;
    let mut tries = tries_for(total > READ_AT_ONCE).saying(saying & !step::AGAIN);
    let (mut done, mut left) = (0, pieces);
    // With those of a datagram that somebody else has taken in the middle of it.
    let mut moved = 0;
    loop {
        let reply = kernel::receive(caller(), fd, total - done, tries.how() | kept, done);
        let form = reply.words().0.number();
        let told = match tries.after(reply) {
            Tried::Done(told) => told,
            Tried::Again => continue,
            Tried::Failed(failure) => return Some(Err(failure)),
            Tried::NotHere => return None,
        };
        let (length, port) = (told & LENGTH, told >> PORT);
        if done > 0 && length == 0 {
            // Somebody else has taken it meanwhile, so this gets the next one.
            (done, left) = (0, pieces);
            continue;
        }
        let wanted = length.min(total);
        let came = (wanted - done).min(area::STAGE_BYTES);
        if left.scatter(came) < came {
            // Another thread has changed the list.
            return Some(Err(Errno::EFAULT.into()));
        }
        done += came;
        moved += came;
        if done == wanted || starts_anew() {
            tries.spend(moved);
            return Some(Ok(Came { length, port, form }));
        }
        tries.has_done_a_part(moved);
    }
}
/// Only the part of the datagram that fits the list counts for a read.
#[inline(always)]
pub fn read_one(fd: i32, list: Pieces, total: u32) -> Option<Moved> {
    let read = receive_one(fd, list, total, KEPT);
    moved(read.map(|result| result.map(|came| came.length.min(total))))
}
