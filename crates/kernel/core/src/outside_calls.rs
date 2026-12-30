//! What the host asks for when it makes a call in a folder of the computer, see `outside`. Each of these is one change under the lock. The
//! host calls the computer before it or after it, and never while anybody has the lock.
use crate::calls::{Caller, begin};
use crate::descriptors::change_flags;
use crate::ends::put_descriptor;
use crate::files::free_descriptor;
use crate::folder::{READABLE, open_again, work_at};
use crate::outside::{Entrance, is_there, left};
use crate::whole_path::{TextBytes, say_path};
use abi::layout::{Errno, FileKind, file_system, mode_flag, open_flag};
use abi::stored::Stored;
use abi::{Answer, Refusal};
use ground::edit::{Edit, edit};
use ground::ids::{Fd, FileId, InodeId, Node};
use ground::lock;
use ground::tables::area::{OutsideFacts, Side};
use ground::tables::files::{Descriptor, File, FileFlags, InFolder};
use ground::tables::store::OpenedBy;
use ground::text::Text;
use ground::word::Named;

/// Who makes the call to which the last answer was `OUTSIDE`. Nobody but its process changes that.
#[unsafe(no_mangle)]
pub extern "C" fn outside_who(caller: u32) {
    let me = Caller::of(caller);
    let [first, second] =
        [Side::First, Side::Second].map(|side| left(me.area(), side).directory().get());
    tell_who(me, first.or(second));
}
#[inline(always)]
fn tell_who(me: Caller, directory: Option<InodeId>) -> &'static OutsideFacts {
    let to = me.area().outside();
    to.uid().put(me.process.uid().get());
    to.gid().put(me.process.gid().get());
    to.umask().put(me.process.umask().get());
    let volume = directory.map_or(0, |directory| directory.row().volume().get());
    to.device().put(file_system::FILES + volume);
    to
}
/// The host may not take the next call for one in a folder, whatever is left from a path that has led there.
#[unsafe(no_mangle)]
pub extern "C" fn outside_over(caller: u32) {
    let area = Caller::of(caller).area();
    for side in [Side::First, Side::Second] {
        left(area, side).directory().put(None);
    }
}
/// A listing that waited for names can refer to its kept directory instead of the
/// original descriptor. Resolve it just as the listing does, even after a replacement.
#[unsafe(no_mangle)]
pub extern "C" fn outside_open(caller: u32, fd: i32) -> Answer {
    tell_open(caller, |me| me.directory(fd).ok_or(Errno::EBADF))
}
/// The same for the open file in this row.
#[unsafe(no_mangle)]
pub extern "C" fn outside_row(caller: u32, file: u32) -> Answer {
    tell_open(caller, |_| Ok(FileId::at(file)))
}
/// The same for the directory that the process works in.
#[unsafe(no_mangle)]
pub extern "C" fn outside_cwd(caller: u32) -> Answer {
    tell_open(caller, |me| me.process.cwd().get().ok_or(Errno::EBADF))
}
#[inline(always)]
fn tell_open(caller: u32, find: impl FnOnce(Caller) -> Result<FileId, Errno>) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |_| {
        let file = find(me)?;
        if !is_there(file) {
            return Ok(false);
        }
        let area = me.area();
        Entrance::Open(file).note(area);
        let to = tell_who(me, left(area, Side::First).directory().get());
        to.flags().put(file.row().flags().get());
        to.kind().put(file.row().in_folder().get().kind());
        Ok::<_, Refusal>(true)
    })
    .into()
}
/// The path of the directory that stands for the folder. It is on the stage then.
#[unsafe(no_mangle)]
pub extern "C" fn outside_path(caller: u32, directory: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let text = Text::begin(me.worker);
        let directory = Node::Stored(mounted(directory)?);
        say_path(locked.quiet(), text, directory)?;
        Ok::<_, Refusal>(TextBytes::of(text)?)
    })
    .into()
}

// Files that the computer opens

/// Gives the process a descriptor for a file that the computer is about to open, and by which the host knows it. So a program that can
/// have no more of them makes no new file and empties none. Until `outside_opened`, only `close` does anything with it.
#[unsafe(no_mangle)]
pub extern "C" fn outside_reserve(
    caller: u32,
    directory: i32,
    ticket: i32,
    kind: i32,
    flags: i32,
    closes_with_exec: i32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let fd = free_descriptor(edit.quiet(), me, 0).ok_or(Errno::EMFILE)?;
        let file = open_in(edit, me, directory, ticket, kind, FileFlags::read(flags))?;
        let high = me.process.fd_high();
        if fd.index() >= high.get() {
            edit.set(high, fd.index() + 1);
        }
        let descriptor = Descriptor::new(file, closes_with_exec != 0);
        edit.set(me.place(fd), Some(descriptor));
        me.area().outside().file().put(file.index());
        Ok::<_, Refusal>(fd)
    })
    .into()
}
/// The computer has opened the file for which `outside_reserve` has told this row, and locks know it by `number` from now on. Another
/// thread may have closed it before.
#[unsafe(no_mangle)]
pub extern "C" fn outside_opened(caller: u32, file: u32, ticket: i32, number: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let row = FileId::at(file).row();
    lock::with(&mut outside, me.worker, |locked| {
        if is_same(row, ticket) {
            let kind = row.in_folder().get().kind();
            locked.set(row.in_folder(), InFolder::new(kind, number));
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The computer has not opened the file after all. Another thread may have something else at the descriptor by now.
#[unsafe(no_mangle)]
pub extern "C" fn outside_take_back(caller: u32, fd: i32, ticket: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let Some(place) = Fd::from_program(fd).map(|fd| me.place(fd)) else {
            return Ok(());
        };
        let is_ours = |descriptor: Descriptor| is_same(descriptor.file().row(), ticket);
        if place.get().is_some_and(is_ours) {
            put_descriptor(locked, me.process, place, None);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The process works in this directory from now on, which the computer has open for it.
#[unsafe(no_mangle)]
pub extern "C" fn outside_work_in(caller: u32, directory: i32, ticket: i32, kind: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let file = open_in(edit, me, directory, ticket, kind, READABLE)?;
        work_at(edit, me, file);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The thread keeps this file for the program that it starts, as `keep_program` does with one of the store.
#[unsafe(no_mangle)]
pub extern "C" fn outside_keep(caller: u32, directory: i32, ticket: i32, kind: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let file = open_in(edit, me, directory, ticket, kind, FileFlags::TO_RUN)?;
        edit.set(me.thread.uses(), Some(file));
        Ok::<_, Refusal>(())
    })
    .into()
}
/// `fcntl(F_SETFL)`, once the host has done its part.
#[unsafe(no_mangle)]
pub extern "C" fn outside_set_flags(caller: u32, fd: i32, ticket: i32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
        if !is_same(file, ticket) {
            return Err(Errno::EBADF.into());
        }
        change_flags(locked, file, flags);
        Ok::<_, Refusal>(())
    })
    .into()
}

/// Locks don't know the file, until `outside_opened` says otherwise.
const NO_NUMBER: u32 = 0;
/// An open file in the folder for which this directory stands. As long as it is open, nobody can unmount that.
#[inline(always)]
fn open_in(
    edit: Edit,
    me: Caller,
    directory: i32,
    ticket: i32,
    kind: i32,
    flags: FileFlags,
) -> Result<FileId, Errno> {
    const ONLY_A_NAME: i32 = open_flag::DIRECTORY | open_flag::PATH;
    let directory = Node::Stored(mounted(directory)?);
    let (name, folder) = (OpenedBy::UNKNOWN, FileKind::Folder);
    let file = open_again(edit, me, directory, name, ONLY_A_NAME, folder, flags)?;
    edit.set(file.row().ticket(), ticket);
    edit.set(file.row().in_folder(), InFolder::new(kind, NO_NUMBER));
    Ok(file)
}
/// The directory in this row, when it still stands for a folder. Somebody may have unmounted that since the walk.
#[inline(always)]
fn mounted(directory: i32) -> Result<InodeId, Errno> {
    InodeId::from_word(directory)
        .filter(|directory| directory.row().mode().get().has(mode_flag::OUTSIDE))
        .ok_or(Errno::ENOENT)
}
/// A ticket is never used for another file. But the word that has it says something else in the row of another kind of file, and when
/// nobody has the file any more.
#[inline(always)]
fn is_same(file: &File, ticket: i32) -> bool {
    file.kind().is(FileKind::Folder)
        && file.ticket().is(ticket)
        && !file.in_folder().get().is_untold()
}
