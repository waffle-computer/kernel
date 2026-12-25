//! Changes of names: `mkdir`, `mkfifo`, `symlink`, `link`, `rename`, `unlink` and `rmdir`. Each is one change under the lock, so nobody sees a
//! file with two names during a `rename`, or with none.
use crate::calls::{Caller, Given, begin, with_paths};
use crate::create::make_named;
use crate::entries::{MAY_CHANGE, NewEntry, free_pieces, may_add, take_away};
use crate::files::find;
use crate::inodes::{Times, dirty_inode, is_kept, lacks_room, no_room, touch_directory};
use crate::leaf::{Last, Leaf, entry_of};
use crate::notices::{By, keep_last_name, tell, tell_gone};
use crate::path::{Name, Who};
use crate::stat::{Head64, Question};
use crate::writes::empty;
use abi::layout::{Errno, FileType, area, may, store, told};
use abi::{Answer, MAKE_FIFO, Refusal};
use core::arch::wasm32::v128;
use ground::bytes::Bytes;
use ground::edit::{Edit, Names, edit};
use ground::host;
use ground::ids::{EntryId, InodeId};
use ground::lock::{Locked, Outside, Quiet};
use ground::tables::area::{Area, Side};
use ground::tables::processes::Uid;
use ground::tables::store::{Mode, head};
use ground::word::Named;

/// Makes a directory, or a FIFO when the mode has [`abi::MAKE_FIFO`].
#[unsafe(no_mangle)]
pub extern "C" fn mknod(
    caller: u32,
    directory: i32,
    mode: u32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = named(directory, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| make_node(outside, me, given, mode))
}
/// Takes a name away, of a directory or of anything else. The answer is 1 when [`reap`] has something to do.
#[unsafe(no_mangle)]
pub extern "C" fn remove(
    caller: u32,
    directory: i32,
    is_directory: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = named(directory, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        remove_name(outside, me, given, is_directory != 0)
    })
}
/// Moves the first path to the second. The answer is as that of [`remove`].
#[unsafe(no_mangle)]
pub extern "C" fn rename(
    caller: u32,
    from: i32,
    from_bytes: u32,
    to: i32,
    to_bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
    e: v128,
    f: v128,
    g: v128,
    h: v128,
) -> Answer {
    let given = named(from, from_bytes, Head64(a, b, c, d));
    let other = named(to, to_bytes, Head64(e, f, g, h));
    with_paths(caller, |outside, me| {
        move_name(outside, me, given, other, Aside::put(me, other))
    })
}
/// Gives the file at the first path the second as another name. `follow` is for a link at the end of the first.
#[unsafe(no_mangle)]
pub extern "C" fn link(
    caller: u32,
    follow: i32,
    from: i32,
    from_bytes: u32,
    to: i32,
    to_bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
    e: v128,
    f: v128,
    g: v128,
    h: v128,
) -> Answer {
    let given = Given::new(from, follow != 0, from_bytes, Head64(a, b, c, d));
    let other = named(to, to_bytes, Head64(e, f, g, h));
    with_paths(caller, |outside, me| {
        add_name(outside, me, given, other, Aside::put(me, other))
    })
}
/// Makes a link at the path that says `text`. No directory belongs to that.
#[unsafe(no_mangle)]
pub extern "C" fn symlink(
    caller: u32,
    directory: i32,
    bytes: u32,
    _: i32,
    text_bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
    e: v128,
    f: v128,
    g: v128,
    h: v128,
) -> Answer {
    let given = named(directory, bytes, Head64(a, b, c, d));
    let text = named(0, text_bytes, Head64(e, f, g, h));
    with_paths(caller, |outside, me| {
        make_link(outside, me, given, Aside::put(me, text))
    })
}
/// The next step of freeing files that nothing names or holds. Answers whether there is more to do.
#[unsafe(no_mangle)]
pub extern "C" fn reap(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        Ok::<bool, Refusal>(reap_step(edit, ms))
    })
    .into()
}
/// None of these calls follows a link that is the last name.
#[inline(always)]
fn named(directory: i32, bytes: u32, path: Head64) -> Given {
    Given::new(directory, false, bytes, path)
}

/// The second text of a call: another path, or what a link is to say. It waits in a place of its own, because a walk along the
/// first path puts the texts of links where it came in.
#[derive(Clone, Copy)]
struct Aside {
    area: &'static Area,
    bytes: u32,
}
impl Aside {
    /// Its first 64 bytes came in registers. A longer one is on the stage, behind the room for the first path.
    #[inline(always)]
    fn put(me: Caller, given: Given) -> Aside {
        let (area, bytes) = (me.area(), given.bytes);
        if bytes > abi::REGISTERS {
            let bytes = bytes.min(area::LONGEST_PATH);
            area.aside()
                .take(area.stage().part(area::PATH_BYTES, bytes));
        } else {
            given.path.put(area.aside());
        }
        Aside { area, bytes }
    }
    #[inline(always)]
    fn text(self) -> &'static Bytes {
        self.area.aside().part(0, self.bytes)
    }
}

/// The directory for a new name and the name, which nobody has there yet. The path is laid out already. Only the name of a new
/// directory may have a slash behind it.
#[inline(always)]
pub fn new_name(
    quiet: Quiet,
    question: Question,
    of_directory: bool,
) -> Result<(InodeId, Name<'static>), Refusal> {
    let leaf = Leaf::of(quiet, question)?;
    let Last::Name(name) = leaf.last else {
        return Err(Errno::EEXIST.into());
    };
    match entry_of(quiet, leaf.parent, name)? {
        Some(_) => Err(Errno::EEXIST.into()),
        None if leaf.has_slash && !of_directory => Err(Errno::ENOENT.into()),
        None => Ok((leaf.parent, name)),
    }
}
/// `NotHere` when somebody wants to hear of what this changes.
#[inline(always)]
pub fn unwatched() -> Result<(), Refusal> {
    if head().watched().is(0) {
        Ok(())
    } else {
        Err(Refusal::NotHere)
    }
}
#[inline(always)]
fn child_of(entry: EntryId) -> Result<InodeId, Refusal> {
    entry.row().child().get().ok_or(Refusal::NotHere)
}
#[inline(always)]
fn is_directory(inode: InodeId) -> bool {
    inode.row().mode().get().is(FileType::Dir)
}
#[inline(always)]
fn is_same_volume(one: InodeId, other: InodeId) -> bool {
    one.row().volume().is(other.row().volume().get())
}

// Making

#[inline(always)]
fn make_node(outside: &mut Outside, me: Caller, given: Given, mode: u32) -> Result<(), Refusal> {
    /// Those of a program's mode that a new directory takes. The others come from the directory that it is in, as on Linux.
    const OF_DIRECTORY: u32 = 0o1777;
    const OF_FIFO: u32 = 0o777;
    let (kind, from_mode) = if mode & MAKE_FIFO == 0 {
        (FileType::Dir, OF_DIRECTORY)
    } else {
        (FileType::Fifo, OF_FIFO)
    };
    let ms = host::now(outside);
    edit(outside, me.worker, |edit| {
        let question = given.by(edit.quiet(), me)?;
        question.lay_out();
        let mode = mode & from_mode & !me.process.umask().get();
        make_named(
            edit,
            me.number(),
            question.start,
            question.bytes,
            kind,
            mode,
            0,
            ms,
        )
        .unpack()
        .map(|_| ())
    })
}
#[inline(always)]
fn make_link(outside: &mut Outside, me: Caller, given: Given, text: Aside) -> Result<(), Refusal> {
    const EVERYTHING: u32 = 0o777;
    if text.bytes == 0 {
        return Err(Errno::ENOENT.into());
    }
    let ms = host::now(outside);
    edit(outside, me.worker, |edit| {
        let question = given.by(edit.quiet(), me)?;
        question.lay_out();
        make_named(
            edit,
            me.number(),
            question.start,
            question.bytes,
            FileType::Link,
            EVERYTHING,
            text.bytes,
            ms,
        )
        .unpack()
        .map(|_| ())
    })
}
/// Another name for a file. A link gets one itself.
#[inline(always)]
fn add_name(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    other: Given,
    text: Aside,
) -> Result<(), Refusal> {
    let ms = host::now(outside);
    edit(outside, me.worker, |edit| {
        let quiet = edit.quiet();
        let inode = find(quiet, given.by(quiet, me)?)?;
        // What is wrong with the first path is told before anything about the second, as on Linux.
        let second = other.by(quiet, me)?;
        text.lay_out();
        let (parent, name) = new_name(quiet, second, false)?;
        if !is_same_volume(inode, parent) {
            return Err(Errno::EXDEV.into());
        }
        if !may_name_again(second.who, inode) {
            return Err(Errno::EPERM.into());
        }
        may_add(second.who, parent, name)?;
        if is_directory(inode) {
            return Err(Errno::EPERM.into());
        }
        if lacks_room(parent.row().volume().get()) {
            return Err(no_room());
        }
        let entry = NewEntry::plan(quiet, parent, name, 0)?;
        edit.open_names(Names::Come, inode, parent);
        let name = entry.give(edit, inode);
        let times = Times::take(quiet, ms);
        edit.add(inode.row().links(), 1);
        edit.set(inode.row().changed(), times.latest);
        dirty_inode(edit, inode);
        touch_directory(edit, parent, times);
        tell(*edit, told::ATTRIBUTES, inode, By::Alone, 0);
        tell(*edit, told::CREATED, inode, By::Name(name), 0);
        Ok(())
    })
}
/// Only the owner of a file may give it another name, or whoever can read and write it anyway. Otherwise a program could keep a file
/// of the system by a name of its own after an update has removed it, together with the mistake that the update repairs. Linux has
/// this as `protected_hardlinks`, and all large distributions turn it on.
#[inline(always)]
fn may_name_again(who: Who, inode: InodeId) -> bool {
    const SET_USER: u32 = 0o4000;
    const SET_GROUP_AND_RUN: u32 = 0o2010;
    let row = inode.row();
    let mode = row.mode().get();
    if who.uid == Uid::ROOT || row.uid().is(who.uid) {
        return true;
    }
    let runs_as_owner =
        mode.bits() & SET_USER != 0 || mode.bits() & SET_GROUP_AND_RUN == SET_GROUP_AND_RUN;
    mode.is(FileType::File) && !runs_as_owner && who.may(row, mode, may::READ | may::WRITE)
}
impl Aside {
    /// Puts it where a walk reads it. What the first path named must be found by then.
    #[inline(always)]
    fn lay_out(self) {
        self.area.path(Side::First).take(self.text());
    }
}

// Moving

/// Whether something is left for [`reap`].
#[inline(always)]
fn move_name(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    other: Given,
    text: Aside,
) -> Result<bool, Refusal> {
    let ms = host::now(outside);
    edit(outside, me.worker, |edit| {
        let quiet = edit.quiet();
        let first = given.by(quiet, me)?;
        first.lay_out();
        let source = Leaf::of(quiet, first)?;
        let entry = match source.last {
            Last::Name(name) => entry_of(quiet, source.parent, name)?.ok_or(Errno::ENOENT),
            Last::Nothing | Last::Here | Last::Above => Err(Errno::EBUSY),
        };
        // As in `add_name`. Whether the first name is there comes after both directories.
        let second = other.by(quiet, me)?;
        text.lay_out();
        let target = Leaf::of(quiet, second)?;
        let (from, to) = (source.parent, target.parent);
        if !is_same_volume(from, to) {
            return Err(Errno::EXDEV.into());
        }
        let Last::Name(name) = target.last else {
            return Err(Errno::EBUSY.into());
        };
        let entry = entry?;
        let inode = child_of(entry)?;
        if (source.has_slash || target.has_slash) && !is_directory(inode) {
            return Err(Errno::ENOTDIR.into());
        }
        if !is_same_volume(from, inode) {
            return Err(Errno::EBUSY.into());
        }
        if to.row().links().is(0) {
            return Err(Errno::ENOENT.into());
        }
        if is_directory(inode) && is_within(to, inode) {
            return Err(Errno::EINVAL.into());
        }
        let over = match entry_of(quiet, to, name)? {
            Some(there) => Some((there, child_of(there)?)),
            None => None,
        };
        if let Some((_, old)) = over {
            if old == inode {
                return Ok(false);
            }
            may_replace(to, old, is_directory(inode))?;
        }
        if !first
            .who
            .may(from.row(), from.row().mode().get(), MAY_CHANGE)
        {
            return Err(Errno::EACCES.into());
        }
        may_add(first.who, to, name)?;
        let new = NewEntry::plan(quiet, to, name, 0)?;

        edit.open_names(Names::Move, from, to);
        edit.open(inode);
        // First, because it may not get the row of a name that goes.
        let renamed = new.give(edit, inode);
        tell_of_move(*edit, inode, entry, renamed);
        take_away(edit, entry);
        if let Some((there, old)) = over {
            keep_last_name(*edit, there, old);
            take_away(edit, there);
        }
        let times = Times::take(quiet, ms);
        edit.set(inode.row().changed(), times.latest);
        dirty_inode(edit, inode);
        if is_directory(inode) && from != to {
            edit.set(inode.row().parent(), Some(to));
            edit.add(from.row().links(), -1);
            edit.add(to.row().links(), 1);
        }
        touch_directory(edit, from, times);
        if to != from {
            touch_directory(edit, to, times);
        }
        let is_gone = match over {
            Some((_, old)) => lose_name(edit, to, old, times),
            None => false,
        };
        tell(*edit, told::MOVED, inode, By::Alone, 0);
        Ok(is_gone && reap_step(edit, ms))
    })
}
/// While it has both names. Apart from `rename`, because hardly anybody watches.
#[inline(never)]
fn tell_of_move(me: Locked, inode: InodeId, from: EntryId, to: EntryId) {
    // No other move has this number before four thousand million others.
    let pair = head().moved().get();
    tell(me, told::MOVED_FROM, inode, By::Name(from), pair);
    tell(me, told::MOVED_TO, inode, By::Name(to), pair);
}
/// Whether a directory is another one, or somewhere below it.
#[inline(never)]
fn is_within(directory: InodeId, other: InodeId) -> bool {
    let mut at = directory;
    while at != other {
        if at == InodeId::ROOT {
            return false;
        }
        let Some(parent) = at.row().parent().get() else {
            ground::trap();
        };
        at = parent;
    }
    true
}
/// Whether something else, which may be a directory, can take the place of `old` in `parent`.
#[inline(always)]
fn may_replace(parent: InodeId, old: InodeId, by_directory: bool) -> Result<(), Errno> {
    if !is_same_volume(parent, old) {
        return Err(Errno::EBUSY);
    }
    match (is_directory(old), by_directory) {
        (true, false) => Err(Errno::EISDIR),
        (false, true) => Err(Errno::ENOTDIR),
        (true, true) if !old.row().count().is(0) => Err(Errno::ENOTEMPTY),
        _ => Ok(()),
    }
}

// Removing

/// Whether something is left for [`reap`].
#[inline(always)]
fn remove_name(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    wants_directory: bool,
) -> Result<bool, Refusal> {
    let ms = host::now(outside);
    edit(outside, me.worker, |edit| {
        let question = given.by(edit.quiet(), me)?;
        question.lay_out();
        let leaf = Leaf::of(edit.quiet(), question)?;
        let parent = leaf.parent;
        let name = match leaf.last {
            Last::Name(name) => name,
            _ if !wants_directory => return Err(Errno::EISDIR.into()),
            Last::Nothing => return Err(Errno::EBUSY.into()),
            Last::Here => return Err(Errno::EINVAL.into()),
            Last::Above => return Err(Errno::ENOTEMPTY.into()),
        };
        let entry = entry_of(edit.quiet(), parent, name)?.ok_or(Errno::ENOENT)?;
        let inode = child_of(entry)?;
        if leaf.has_slash && !wants_directory {
            // Only a directory has such a name, and this call removes none.
            let errno = if is_directory(inode) {
                Errno::EISDIR
            } else {
                Errno::ENOTDIR
            };
            return Err(errno.into());
        }
        let row = parent.row();
        if !question.who.may(row, row.mode().get(), MAY_CHANGE) {
            return Err(Errno::EACCES.into());
        }
        may_remove(parent, inode, wants_directory)?;

        edit.open_names(Names::Move, parent, inode);
        tell(*edit, told::DELETED, inode, By::Name(entry), 0);
        keep_last_name(*edit, entry, inode);
        take_away(edit, entry);
        let times = Times::take(edit.quiet(), ms);
        let is_gone = lose_name(edit, parent, inode, times);
        touch_directory(edit, parent, times);
        Ok(is_gone && reap_step(edit, ms))
    })
}
#[inline(always)]
fn may_remove(parent: InodeId, inode: InodeId, wants_directory: bool) -> Result<(), Errno> {
    match (is_directory(inode), wants_directory) {
        (true, false) => return Err(Errno::EISDIR),
        (false, true) => return Err(Errno::ENOTDIR),
        _ => {}
    }
    // Another volume has its place there.
    if !is_same_volume(parent, inode) {
        return Err(Errno::EBUSY);
    }
    if wants_directory && !inode.row().count().is(0) {
        return Err(Errno::ENOTEMPTY);
    }
    Ok(())
}
/// `parent` has lost a name of this one. Answers whether nothing names or holds it any more.
#[inline(always)]
fn lose_name(edit: Edit, parent: InodeId, inode: InodeId, times: Times) -> bool {
    let row = inode.row();
    edit.open(inode);
    if is_directory(inode) {
        edit.set(row.links(), 0);
        edit.set(row.above(), parent.row().file().get() & !store::ON_DISK);
        edit.add(parent.row().links(), -1);
    } else {
        edit.add(row.links(), -1);
        tell(*edit, told::ATTRIBUTES, inode, By::Alone, 0);
    }
    edit.set(row.changed(), times.latest);
    dirty_inode(edit, inode);
    let is_gone = row.links().is(0) && row.opens().is(0);
    if is_gone {
        let_die(edit, inode);
    }
    is_gone
}

// Freeing

/// Nothing names or holds this one any more.
#[inline(always)]
pub fn let_die(edit: Edit, inode: InodeId) {
    edit.set(inode.row().next_dying(), head().dying().get());
    edit.set(head().dying(), Some(inode));
}
/// Frees what the first dying file has, and then the file. Of a long one it frees only a part, so that nobody waits for the size of
/// somebody else's file, and the next step goes on. Whoever is ended before that leaves it to the next one that comes here. Answers
/// whether there is more to do.
#[inline(always)]
pub fn reap_step(edit: Edit, ms: f64) -> bool {
    let Some(inode) = head().dying().get() else {
        return false;
    };
    if take_what_it_has(edit, inode, ms) {
        forget(edit, inode);
    }
    !head().dying().is(None)
}
/// Whether it has nothing any more.
#[inline(always)]
fn take_what_it_has(edit: Edit, inode: InodeId, ms: f64) -> bool {
    let row = inode.row();
    edit.open(inode);
    match row.mode().get().kind() {
        Some(FileType::Dir) => {
            touch_directory(edit, inode, Times::take(edit.quiet(), ms));
            true
        }
        Some(FileType::Link) => {
            free_pieces(edit, row.text().get());
            edit.set(row.text(), None);
            true
        }
        kind => {
            let left = empty(edit, inode, ms);
            if kind == Some(FileType::File) && !row.aux().is(0) {
                // Its contents were elsewhere, and this says where.
                free_pieces(edit, EntryId::from_word(row.aux().get()));
                edit.set(row.aux(), 0);
            }
            left == 0
        }
    }
}
/// The first dying file has nothing any more.
#[inline(always)]
fn forget(edit: Edit, inode: InodeId) {
    let row = inode.row();
    tell_gone(*edit, inode);
    edit.set(row.mode(), Mode::FREE);
    edit.set(head().dying(), row.next_dying().get());
    edit.set(row.next_dying(), None);
    if is_kept(row.volume().get()) {
        // The disk Worker frees the row when it has written that the file is gone.
        return dirty_inode(edit, inode);
    }
    edit.set(row.next_free(), head().inode_free().get());
    edit.set(head().inode_free(), Some(inode));
}
