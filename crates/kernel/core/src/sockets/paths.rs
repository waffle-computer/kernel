//! Local sockets whose name is a file. The address on the stage has the path behind its first byte: any bytes, up to a zero.
use super::names::{NAME, set_name, staged};
use super::{AT_ONCE, socket_of};
use crate::attributes::may_use;
use crate::calls::{Caller, Given};
use crate::create::{Maker, NewFile, make_named};
use crate::files::find_goal;
use crate::making::Finding;
use crate::names::new_name_by;
use crate::outside::not_there;
use crate::path::{Ending, Who};
use crate::room::with_room;
use crate::stat::{Head64, Question};
use abi::Refusal;
use abi::layout::{Domain, Errno, FileType, may, store};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::host;
use ground::ids::{InodeId, Node, SocketId};
use ground::lock::{Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::Side;
use ground::tables::store::Inode;
use ground::word::Named;

/// The name in the address goes where no walk writes, because the path lies over the address.
#[inline(always)]
fn put_aside(me: Caller, bytes: u32) -> &'static Bytes {
    put_aside_from(me, NAME, bytes - NAME)
}
/// The same for a name that begins at `from` on the stage.
#[inline(always)]
fn put_aside_from(me: Caller, from: u32, bytes: u32) -> &'static Bytes {
    let name = me.area().aside().part(0, bytes);
    name.take(staged(me.worker, from, bytes));
    name
}
/// Puts the path where a walk reads it. It ends before the first zero. A relative one starts at `start`.
#[inline(always)]
fn path_of(me: Caller, start: i32, name: &Bytes) -> Given {
    let mut bytes = 0;
    while bytes < name.len() && name.byte(bytes) != 0 {
        bytes += 1;
    }
    let path = me.area().path(Side::First);
    path.take(name.part(0, bytes));
    Given::new(start, true, bytes, Head64::at(path))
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
pub fn at_path(
    quiet: Quiet,
    caller: u32,
    start: i32,
    bytes: u32,
) -> Packed<Result<SocketId, Refusal>> {
    let found = find_file(quiet, Caller::of(caller), start, bytes);
    Packed::new(found.map_err(not_there))
}
#[inline(always)]
fn find_file(quiet: Quiet, me: Caller, start: i32, bytes: u32) -> Result<SocketId, Refusal> {
    let question = path_of(me, start, put_aside(me, bytes)).by(quiet, me)?;
    let goal = find_goal(quiet, question)?;
    may_use(quiet, me.number(), question.who, goal, may::WRITE).unpack()?;
    // Nobody listens at a file of `/proc`, and not at a socket that is open there either.
    let Ending::File(Node::Stored(file)) = goal.ending() else {
        return Err(Errno::ECONNREFUSED.into());
    };
    let file = file.row();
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
pub fn bind_to_path(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    start: i32,
    bytes: u32,
) -> Result<(), Refusal> {
    let ms = host::now(outside);
    let name = put_aside(me, bytes);
    with_room::<false, _, _>(outside, me.worker, |edit| {
        let socket = local_at(me, fd)?;
        let question = path_of(me, start, name).by(edit.quiet(), me)?;
        let made = make_named(
            edit,
            me.number(),
            question.who,
            question.start,
            question.bytes,
            FileType::Socket,
            socket.row().mode().get().bits()
                & store::PERMISSIONS as u32
                & !me.process.umask().get(),
            socket.word() as u32,
            ms,
        );
        give_name(edit, socket, name, made.unpack()).map(|_| ())
    })
    .map_err(not_there)
}
/// The same for a service of the page: the name on the stage is one in the directory that the page says beside the call. The file is
/// `owner`'s, who must be allowed to make it. Answers its number. The page brings the names that programs still miss, so it doesn't ask
/// for this one.
#[inline(always)]
pub fn bind_for(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    owner: Who,
) -> Result<i32, Refusal> {
    // Who may write to the file may connect.
    const ITS_OWNER: u32 = 0o600;
    /// No descriptor.
    const AS_THE_PAGE_SAYS: i32 = -1;
    let ms = host::now(outside);
    let name = put_aside_from(me, 0, bytes);
    with_room::<false, _, _>(outside, me.worker, |edit| {
        let socket = local_at(me, fd)?;
        let question = path_of(me, AS_THE_PAGE_SAYS, name).by(edit.quiet(), me)?;
        let question = Question {
            who: owner,
            ..question
        };
        let maker = Maker {
            kind: FileType::Socket,
            who: owner,
            permissions: ITS_OWNER,
            aux: socket.word(),
            ms,
        };
        let made = new_name_by(Finding::Any, edit, question, false)
            .and_then(|(parent, name)| NewFile::plan(edit, owner, parent, name, 0))
            .map(|new| new.make(edit, maker).id());
        give_name(edit, socket, name, made)
    })
}
#[inline(always)]
fn local_at(me: Caller, fd: i32) -> Result<SocketId, Refusal> {
    let (_, socket) = socket_of(me, fd, AT_ONCE)?;
    if socket.row().domain().is(Domain::Unix) {
        Ok(socket)
    } else {
        Err(Errno::EAFNOSUPPORT.into())
    }
}
/// Gives a socket the name of the file that was just made for it. Answers the number that both have then.
#[inline(always)]
fn give_name(
    edit: Edit,
    socket: SocketId,
    name: &Bytes,
    made: Result<InodeId, Refusal>,
) -> Result<i32, Refusal> {
    let row = socket.row();
    let file = made.map_err(is_taken)?;
    if !row.name_length().is(0) {
        return Err(Errno::EINVAL.into());
    }
    let number = number_of(file.row());
    edit.set(row.inode(), number);
    set_name(*edit, row, name);
    Ok(number)
}
#[inline(always)]
fn is_taken(refusal: Refusal) -> Refusal {
    if refusal == Errno::EEXIST.into() {
        Errno::EADDRINUSE.into()
    } else {
        refusal
    }
}
