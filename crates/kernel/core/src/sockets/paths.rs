//! Local sockets whose name is a file. The address on the stage has the path behind its first byte: any bytes, up to a zero.
use super::names::{NAME, set_name, staged};
use super::{AT_ONCE, socket_of};
use crate::calls::{AT_CWD, Caller, Given};
use crate::create::{Maker, NewFile};
use crate::files::find;
use crate::names::{new_name, unwatched};
use crate::stat::Head64;
use abi::Refusal;
use abi::layout::{Domain, Errno, FileType, may, store};
use ground::bytes::Bytes;
use ground::edit::edit;
use ground::host;
use ground::ids::SocketId;
use ground::lock::{Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::Side;
use ground::tables::store::Inode;
use ground::word::Named;

/// The name in the address goes where no walk writes, because the path lies over the address.
#[inline(always)]
fn put_aside(me: Caller, bytes: u32) -> &'static Bytes {
    let name = me.area().aside().part(0, bytes - NAME);
    name.take(staged(me.worker, NAME, bytes - NAME));
    name
}
/// Puts the path where a walk reads it. It ends before the first zero.
#[inline(always)]
fn path_of(me: Caller, name: &Bytes) -> Given {
    let mut bytes = 0;
    while bytes < name.len() && name.byte(bytes) != 0 {
        bytes += 1;
    }
    let path = me.area().path(Side::First);
    path.take(name.part(0, bytes));
    Given {
        directory: AT_CWD,
        follow: true,
        bytes,
        path: Head64::at(path),
    }
}
/// The number that a socket and its file both have. That of a file in memory is below zero, so it isn't the one of a file on disk.
#[inline(always)]
fn number_of(file: &Inode) -> i32 {
    let number = file.file().get() & !store::ON_DISK;
    if file.volume().is(store::FIRST_VOLUME) {
        number
    } else {
        -number
    }
}

/// The socket at the path of the address, which has `bytes` bytes. Whoever connects has to be allowed to write to its file.
#[inline(never)]
pub fn at_path(quiet: Quiet, caller: u32, bytes: u32) -> Packed<Result<SocketId, Refusal>> {
    Packed::new(find_file(quiet, Caller::of(caller), bytes))
}
#[inline(always)]
fn find_file(quiet: Quiet, me: Caller, bytes: u32) -> Result<SocketId, Refusal> {
    let question = path_of(me, put_aside(me, bytes)).by(me)?;
    let file = find(quiet, question)?.row();
    if !question.who.may(file, file.mode().get(), may::WRITE) {
        return Err(Errno::EACCES.into());
    }
    // Whatever else has a word here is refused too, because no other file ever gets this number. But a listener of the internet
    // counts in that word of its row, and may have come to the same one.
    SocketId::from_word(file.aux().get())
        .filter(|socket| {
            let row = socket.row();
            row.domain().is(Domain::Unix) && row.inode().is(number_of(file))
        })
        .ok_or(Errno::ECONNREFUSED.into())
}

/// Makes the file and gives the socket its name, as one change. So nobody finds one without the other.
#[inline(always)]
pub fn bind_to_path(outside: &mut Outside, me: Caller, fd: i32, bytes: u32) -> Result<(), Refusal> {
    const EVERYTHING: u32 = 0o777;
    let ms = host::now(outside);
    edit(outside, me.worker, |edit| {
        let (_, socket) = socket_of(me, fd, AT_ONCE)?;
        let row = socket.row();
        if !row.domain().is(Domain::Unix) {
            return Err(Errno::EAFNOSUPPORT.into());
        }
        unwatched()?;
        let name = put_aside(me, bytes);
        let question = path_of(me, name).by(me)?;
        let (parent, last) = new_name(edit.quiet(), question, false).map_err(is_taken)?;
        let new = NewFile::plan(edit.quiet(), question.who, parent, last, 0)?;
        if !row.name_length().is(0) {
            return Err(Errno::EINVAL.into());
        }
        let maker = Maker {
            kind: FileType::Socket,
            who: question.who,
            permissions: EVERYTHING & !me.process.umask().get(),
            ms,
        };
        let file = new.make(edit, maker);
        edit.fill(file.field(Inode::aux), socket.word());
        edit.set(row.inode(), number_of(file.id().row()));
        set_name(*edit, row, name);
        Ok(())
    })
}
#[inline(always)]
fn is_taken(refusal: Refusal) -> Refusal {
    if refusal == Errno::EEXIST.into() {
        Errno::EADDRINUSE.into()
    } else {
        refusal
    }
}
