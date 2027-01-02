//! Changes of names: `mkdir`, `mkfifo`, `symlink`, `link`, `rename`, `unlink` and `rmdir`. Each is one change under the lock, so nobody sees a
//! file with two names during a `rename`, or with none.
use crate::attributes::owns;
use crate::calls::{Caller, Given, begin, can_be_path, with_paths};
use crate::create::{make_named, runs_as_group};
use crate::entries::{Beside, NewEntry, free_pieces, may_add, may_change, rows_of, take_away};
use crate::files::{find_goal, is_leaving};
use crate::inodes::{Times, dirty_inode, hand_back, is_kept, lacks_room, no_room, touch_directory};
use crate::leaf::{Last, Leaf, child_of, entry_by, entry_of};
use crate::notices::{By, keep_last_name, tell, tell_gone};
use crate::outside;
use crate::path::{Ending, Everywhere, Name, Rule, Who, count_links_from};
use crate::proc;
use crate::room::{before_reuse, with_room};
use crate::shares::count_rows;
use crate::stat::{Head64, Question};
use crate::writes::empty;
use abi::layout::{Errno, FileType, may, mode_bit, store, told};
use abi::{Answer, MAKE_FIFO, Refusal};
use core::arch::wasm32::v128;
use ground::edit::{Edit, Names, edit};
use ground::free::Listed;
use ground::host;
use ground::ids::{EntryId, HandleId, InodeId, Node, ProcId};
use ground::lock::{Locked, Outside, Quiet};
use ground::tables::area::{Area, Side};
use ground::tables::processes::Uid;
use ground::tables::store::{Mode, OpenedBy, head};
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
        move_name(outside, me, given, Aside::put(me, other))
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
        add_name(outside, me, given, Aside::put(me, other))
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
/// The next step of freeing files that nothing names or holds. Answers whether there is more to do. Mostly there is nothing, and then
/// it takes no lock.
#[unsafe(no_mangle)]
pub extern "C" fn reap(caller: u32) -> Answer {
    if !is_any_dying() {
        return Answer::DONE;
    }
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        Ok::<bool, Refusal>(reap_apart(edit, ms))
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
    given: Given,
}
impl Aside {
    /// Its first 64 bytes came in registers. A longer one is on the stage, behind the room for the first path.
    #[inline(always)]
    fn put(me: Caller, given: Given) -> Aside {
        let area = me.area();
        let (bytes, given) = given.put_aside(area);
        Aside { area, bytes, given }
    }
    /// What it asks as a path, see [`Given::by`].
    #[inline(always)]
    fn by(self, quiet: Quiet, me: Caller) -> Result<Question, Refusal> {
        self.given.by(quiet, me)
    }
    /// The first path leads into a folder of the computer.
    #[inline(always)]
    fn by_outside(self, edit: Edit, me: Caller, link: bool) -> Refusal {
        by_outside(
            edit,
            me.number(),
            self.given.directory,
            self.given.bytes,
            link,
        )
    }
    /// Puts it where a walk reads it. What the first path named must be found by then.
    #[inline(always)]
    fn lay_out(self, question: Question) {
        let text = self.area.aside().part(0, question.bytes);
        self.area.path(Side::First).take(text);
        count_links_from(self.area, question.passed);
    }
    /// Whether a try leaves less than it was given: `first` is where this one is laid out, or following this one uses it up.
    #[inline(always)]
    fn uses_up(self, first: Given, me: Caller) -> bool {
        first.is_on_stage() || self.given.is_used_up(me)
    }
}
/// The first path of a call leads into a folder of the computer. The second one is followed all the same, up to its last name.
#[inline(never)]
fn by_outside(edit: Edit, caller: u32, directory: i32, bytes: u32, link: bool) -> Refusal {
    let quiet = edit.quiet();
    let me = Caller::of(caller);
    let (area, aside) = (me.area(), me.area().aside());
    let [first, second] = [Side::First, Side::Second].map(|side| area.path(side));
    outside::of_both(area, |rest| {
        let asked = Given::beside(area, directory, bytes).by(quiet, me);
        // What is left of the first path takes the place of this one.
        if let Ok(question) = asked {
            second.take(aside.part(0, question.bytes));
        }
        aside.take(first.part(0, rest));
        let question = asked?;
        first.take(second.part(0, question.bytes));
        count_links_from(area, question.passed);
        // A link needs a vacant destination. Rename compares the two mounts before the last names.
        if link {
            return new_name(edit, question, false).map(|_| ());
        }
        Leaf::of(quiet, question).map(|_| ())
    })
}

/// The directory for a new name and the name, which nobody has there yet. The path is laid out already. Only the name of a new
/// directory may have a slash behind it.
#[inline(always)]
pub fn new_name(
    edit: Edit,
    question: Question,
    of_directory: bool,
) -> Result<(InodeId, Name<'static>), Refusal> {
    new_name_by(Everywhere, edit, question, of_directory)
}
/// The same for whoever has this rule, which says what it means that there is no such name yet.
#[inline(always)]
pub fn new_name_by(
    rule: impl Rule,
    edit: Edit,
    question: Question,
    of_directory: bool,
) -> Result<(InodeId, Name<'static>), Refusal> {
    let leaf = Leaf::of(edit.quiet(), question)?;
    let Last::Name(name) = leaf.last else {
        return Err(Errno::EEXIST.into());
    };
    let parent = leaf.in_store(edit.quiet(), question, |_, _| Errno::EEXIST)?;
    match entry_by(edit.quiet(), rule, edit.worker().area(), parent, name)? {
        Some(_) => Err(Errno::EEXIST.into()),
        None if leaf.has_slash && !of_directory => Err(Errno::ENOENT.into()),
        None => Ok((parent, name)),
    }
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
    let is_used_up = given.is_used_up(me);
    with_room::<false, _, _>(outside, me.worker, |edit| {
        if is_used_up {
            before_reuse(edit)?;
        }
        let question = given.by(edit.quiet(), me)?;
        question.lay_out();
        let mode = mode & from_mode & !me.process.umask().get();
        make_named(
            edit,
            me.number(),
            question.who,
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
    can_be_path(text.bytes)?;
    let ms = host::now(outside);
    let is_used_up = given.is_used_up(me);
    with_room::<false, _, _>(outside, me.worker, |edit| {
        if is_used_up {
            before_reuse(edit)?;
        }
        let question = given.by(edit.quiet(), me)?;
        question.lay_out();
        make_named(
            edit,
            me.number(),
            question.who,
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
fn add_name(outside: &mut Outside, me: Caller, given: Given, other: Aside) -> Result<(), Refusal> {
    let ms = host::now(outside);
    let is_used_up = other.uses_up(given, me);
    with_room::<false, _, _>(outside, me.worker, |edit| {
        if is_used_up {
            before_reuse(edit)?;
        }
        let quiet = edit.quiet();
        let found = given.by(quiet, me);
        let found = match found.and_then(|first| find_goal(quiet, first)) {
            Err(Refusal::Outside) => return Err(other.by_outside(edit, me, true)),
            found => found?,
        };
        // What is wrong with the first path is told before anything about the second, as on Linux.
        let of_second = |refusal| outside::of_second(me.area(), refusal);
        let second = other.by(quiet, me).map_err(of_second)?;
        other.lay_out(second);
        let (parent, name) = new_name(edit, second, false).map_err(of_second)?;
        let inode = match found.ending() {
            Ending::File(Node::Stored(inode)) if is_same_volume(inode, parent) => inode,
            _ => return Err(Errno::EXDEV.into()),
        };
        if !may_name_again(second.who, inode) {
            return Err(Errno::EPERM.into());
        }
        may_add(second.who, parent, name)?;
        if is_directory(inode) {
            return Err(Errno::EPERM.into());
        }
        // Somebody has it open, and its last name is gone. Then it gets none any more.
        if inode.row().links().is(0) {
            return Err(Errno::ENOENT.into());
        }
        let volume = parent.row().volume().get();
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0));
        }
        let entry = NewEntry::plan(edit, parent, name, 0, Beside::Nothing)?;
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
    let row = inode.row();
    let mode = row.mode().get();
    if who.uid == Uid::ROOT || row.uid().is(who.uid) {
        return true;
    }
    let runs_as_owner = mode.bits() & mode_bit::SET_USER != 0 || runs_as_group(mode.bits());
    mode.is(FileType::File) && !runs_as_owner && who.may(row, mode, may::READ | may::WRITE)
}

// Moving

/// The destination overwrites the source path. Keep the lookup result until both parents
/// are known, since a change of mount takes precedence over an error in the final name.
enum Source {
    Stored(InodeId, Result<EntryId, Refusal>),
    Computed(ProcSource),
}
struct ProcSource {
    parent: ProcId,
    file: Result<ProcId, Refusal>,
    has_slash: bool,
}
impl Source {
    #[inline(always)]
    fn lookup(edit: Edit, source: Leaf, first: Question) -> Result<Self, Refusal> {
        let from = match source.parent {
            Node::Stored(from) => from,
            Node::Computed(parent) => {
                return Ok(Self::Computed(ProcSource::lookup(
                    edit.quiet(),
                    parent,
                    source,
                    first,
                )));
            }
        };
        let entry = match source.last {
            Last::Name(name) => match entry_of(edit, from, name) {
                Ok(entry) => entry.ok_or(Refusal::Errno(Errno::ENOENT)),
                Err(Refusal::Errno(errno)) => Err(errno.into()),
                Err(elsewhere) => return Err(elsewhere),
            },
            _ => Err(Errno::EBUSY.into()),
        };
        Ok(Self::Stored(from, entry))
    }
}

/// Whether something is left for [`reap`].
#[inline(always)]
fn move_name(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    other: Aside,
) -> Result<bool, Refusal> {
    let ms = host::now(outside);
    let is_used_up = other.uses_up(given, me);
    with_room::<false, _, _>(outside, me.worker, move |edit| {
        if is_used_up {
            before_reuse(edit)?;
        }
        let quiet = edit.quiet();
        let first = given.by(quiet, me).and_then(move |first| {
            first.lay_out();
            Ok((first, Leaf::of(quiet, first)?))
        });
        let (first, source) = match first {
            Err(Refusal::Outside) => return Err(other.by_outside(edit, me, false)),
            first => first?,
        };
        let found = Source::lookup(edit, source, first)?;
        let area = me.area();
        let of_second = move |refusal| outside::of_second(area, refusal);
        let second = other.by(quiet, me).map_err(of_second)?;
        other.lay_out(second);
        let (from, entry) = match found {
            Source::Stored(from, entry) => (from, entry),
            Source::Computed(file) => return file.rename(quiet, second).map_err(of_second),
        };
        let target = Leaf::of(quiet, second).map_err(of_second)?;
        let to = match target.parent {
            Node::Stored(to) if is_same_volume(from, to) => to,
            _ => return Err(Errno::EXDEV.into()),
        };
        let Last::Name(name) = target.last else {
            return Err(Errno::EBUSY.into());
        };
        let entry = entry?;
        let inode = child_of(entry);
        if to.row().links().is(0) {
            return Err(Errno::ENOENT.into());
        }
        #[expect(clippy::manual_map, reason = "with `map` this call would need a stack")]
        let over = match entry_of(edit, to, name)? {
            Some(there) => Some((there, child_of(there))),
            None => None,
        };
        // What Linux asks, in its order. First whether one of them is somewhere in the other.
        if is_directory(inode) && is_within(edit.quiet(), to, inode) {
            return Err(Errno::EINVAL.into());
        }
        if over.is_some_and(|(_, old)| is_directory(old) && is_within(edit.quiet(), from, old)) {
            return Err(Errno::ENOTEMPTY.into());
        }
        if (source.has_slash || target.has_slash) && !is_directory(inode) {
            return Err(Errno::ENOTDIR.into());
        }
        if over.is_some_and(|(_, old)| old == inode) {
            return Ok(false);
        }
        let who = first.who;
        may_take(who, from, inode)?;
        match over {
            Some((_, old)) => {
                may_take(who, to, old)?;
                has_type(old, is_directory(inode))?;
            }
            None => may_add(who, to, name)?,
        }
        // A directory changes itself when it gets another one above it.
        let gets_parent = is_directory(inode) && from != to;
        if gets_parent && !who.may(inode.row(), inode.row().mode().get(), may::WRITE) {
            return Err(Errno::EACCES.into());
        }
        has_no_volume(from, inode)?;
        if let Some((_, old)) = over {
            has_no_volume(to, old)?;
            is_empty(old)?;
        }
        let leaving = rows_of(entry) + over.map_or(0, |(there, _)| rows_of(there));
        let beside = Beside::Leaving {
            rows: leaving,
            grows: from != to && over.is_none(),
        };
        let new = NewEntry::plan(edit, to, name, 0, beside)?;

        edit.open_names(Names::Move, from, to);
        edit.open(inode);
        // First, because it may not get the row of a name that goes.
        let renamed = new.give(edit, inode);
        tell_of_move(*edit, inode, entry, renamed);
        pass_name(edit, inode, entry, renamed.into());
        take_away(edit, entry);
        if let Some((there, old)) = over {
            keep_last_name(*edit, there, old);
            pass_name(edit, old, there, OpenedBy::REMOVED);
            take_away(edit, there);
        }
        let times = Times::take(quiet, ms);
        edit.set(inode.row().changed(), times.latest);
        dirty_inode(edit, inode);
        if gets_parent {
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
        Ok(is_gone && reap_apart(edit, ms))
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
pub fn is_within(_: Quiet, directory: InodeId, other: InodeId) -> bool {
    let mut at = directory;
    while at != other {
        if at == InodeId::ROOT {
            return false;
        }
        let Some(parent) = at.row().parent().get() else {
            ground::broken(ground::Place::DirectoryWithoutParent, at.number());
        };
        at = parent;
    }
    true
}
/// An errno when a call wants a directory and this is none, or the other way round.
#[inline(always)]
fn has_type(inode: InodeId, wants_directory: bool) -> Result<(), Errno> {
    match (is_directory(inode), wants_directory) {
        (true, false) => Err(Errno::EISDIR),
        (false, true) => Err(Errno::ENOTDIR),
        _ => Ok(()),
    }
}
/// `EBUSY` when another volume has its place at the name in `parent` that leads to this one.
#[inline(always)]
fn has_no_volume(parent: InodeId, inode: InodeId) -> Result<(), Errno> {
    if is_same_volume(parent, inode) {
        Ok(())
    } else {
        Err(Errno::EBUSY)
    }
}
/// `ENOTEMPTY` for a directory with names in it.
#[inline(always)]
fn is_empty(inode: InodeId) -> Result<(), Errno> {
    if is_directory(inode) && !inode.row().count().is(0) {
        Err(Errno::ENOTEMPTY)
    } else {
        Ok(())
    }
}
/// Whether `who` may take the name of `inode` out of `directory`. In one with the sticky bit, such as `/tmp`, everybody can make files,
/// and only who owns the file or the directory takes names away.
#[inline(always)]
pub fn may_take(who: Who, directory: InodeId, inode: InodeId) -> Result<(), Errno> {
    let row = directory.row();
    may_change(who, row)?;
    let is_free = row.mode().get().bits() & mode_bit::STICKY == 0;
    if is_free || owns(who, inode.row()) || owns(who, row) {
        Ok(())
    } else {
        Err(Errno::EPERM)
    }
}

impl ProcSource {
    #[inline(always)]
    fn lookup(quiet: Quiet, parent: ProcId, source: Leaf, first: Question) -> Self {
        let file = match source.last {
            Last::Name(_) => source.proc_file(quiet, first),
            _ => Err(Errno::EBUSY.into()),
        };
        Self {
            parent,
            file,
            has_slash: source.has_slash,
        }
    }

    /// As for stored names, both lookups and ancestry checks precede the trailing slash.
    #[inline(always)]
    fn rename(self, quiet: Quiet, second: Question) -> Result<bool, Refusal> {
        let target = Leaf::of(quiet, second)?;
        let Node::Computed(to) = target.parent else {
            return Err(Errno::EXDEV.into());
        };
        let Last::Name(_) = target.last else {
            return Err(Errno::EBUSY.into());
        };
        let source = self.file?;
        let other = target.proc_file(quiet, second)?;
        proc::rename(
            quiet,
            self.parent,
            source,
            to,
            other,
            self.has_slash || target.has_slash,
            second.thread.home().get(),
        )?;
        Ok(false)
    }
}

// Removing

/// A slash requires a directory, and unlink cannot remove one.
#[inline(always)]
fn unlink_slash(directory: bool) -> Errno {
    if directory {
        Errno::EISDIR
    } else {
        Errno::ENOTDIR
    }
}

#[inline(always)]
fn proc_removal(
    quiet: Quiet,
    question: Question,
    parent: ProcId,
    file: ProcId,
    wants_directory: bool,
    has_slash: bool,
) -> Errno {
    if !wants_directory && has_slash {
        return unlink_slash(proc::is_directory(file));
    }
    let looks = question.thread.home().get();
    match proc::may_change_names(quiet, parent, looks) {
        Err(errno) => errno,
        Ok(()) if wants_directory => Errno::ENOTDIR,
        Ok(()) => Errno::EPERM,
    }
}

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
        let name = match leaf.last {
            Last::Name(name) => name,
            _ if !wants_directory => return Err(Errno::EISDIR.into()),
            Last::Nothing => return Err(Errno::EBUSY.into()),
            Last::Here => return Err(Errno::EINVAL.into()),
            Last::Above => return Err(Errno::ENOTEMPTY.into()),
        };
        let parent = leaf.in_store(edit.quiet(), question, |parent, file| {
            proc_removal(
                edit.quiet(),
                question,
                parent,
                file,
                wants_directory,
                leaf.has_slash,
            )
        })?;
        let entry = entry_of(edit, parent, name)?.ok_or(Errno::ENOENT)?;
        let inode = child_of(entry);
        if leaf.has_slash && !wants_directory {
            return Err(unlink_slash(is_directory(inode)).into());
        }
        may_take(question.who, parent, inode)?;
        has_type(inode, wants_directory)?;
        has_no_volume(parent, inode)?;
        is_empty(inode)?;

        edit.open_names(Names::Move, parent, inode);
        tell(*edit, told::DELETED, inode, By::Name(entry), 0);
        keep_last_name(*edit, entry, inode);
        pass_name(edit, inode, entry, OpenedBy::REMOVED);
        take_away(edit, entry);
        let times = Times::take(edit.quiet(), ms);
        // The directory first. A page looks without the lock whether anything is unsaved, and a file without a name doesn't count.
        touch_directory(edit, parent, times);
        let is_gone = lose_name(edit, parent, inode, times);
        Ok(is_gone && reap_step(edit, ms))
    })
}
/// Whoever has this file open by the name `from` has it by `to` from now on. So its name is still known when it has several. The undo
/// has room for all handles that there can be.
#[inline(always)]
fn pass_name(edit: Edit, inode: InodeId, from: EntryId, to: OpenedBy) {
    if !inode.row().opens().is(0) && !is_directory(inode) {
        pass_to_handles(edit, inode, from, to);
    }
}
#[inline(never)]
fn pass_to_handles(edit: Edit, inode: InodeId, from: EntryId, to: OpenedBy) {
    let handles = (1..HandleId::high().get() as i32).filter_map(HandleId::from_word);
    for row in handles.map(HandleId::row) {
        if row.node().is(Some(Node::Stored(inode))) && row.opened_by().is(from.into()) {
            edit.set(row.opened_by(), to);
        }
    }
}
/// `parent` has lost a name of this one. Answers whether nothing names or holds it any more.
#[inline(always)]
pub fn lose_name(edit: Edit, parent: InodeId, inode: InodeId, times: Times) -> bool {
    let row = inode.row();
    edit.open(inode);
    // Whoever sees without the lock that the name is gone also sees that the directory is in the list. On ARM the plain store of the
    // link count may move above the atomic one, but not above the atomic load behind it.
    edit.confirm(head().dirty_inodes());
    head().dirty_inodes().load();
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
    let is_gone = is_dying(inode);
    if is_gone {
        let_die(*edit, inode);
    }
    is_gone
}

// Freeing

/// Whether nothing names or holds this one, so that it is freed or waits for that. No path leads there. Whoever knows only its row must
/// not open it, because nobody takes it from the list again.
#[inline(always)]
pub fn is_dying(inode: InodeId) -> bool {
    let row = inode.row();
    row.links().is(0) && row.opens().is(0)
}
/// Nothing names or holds this one any more.
#[inline(always)]
pub fn let_die(me: Locked, inode: InodeId) {
    me.set(inode.row().next_dying(), head().dying().get());
    me.set(head().dying(), Some(inode));
}
/// One less has this one open, or keeps it for its call.
#[inline(always)]
pub fn use_less(me: Locked, inode: InodeId) {
    let opens = inode.row().opens();
    me.add(opens, -1);
    if opens.is(0) {
        closed_last(me, inode);
    }
}
/// Nobody has this one open any more. What it has is freed after this change, by [`reap`], because it may be a lot.
#[inline(always)]
fn closed_last(me: Locked, inode: InodeId) {
    let row = inode.row();
    if row.links().is(0) {
        let_die(me, inode);
    } else if is_leaving(row) {
        hand_back(me, inode);
    }
}
/// The next one that is freed. Another one than before says that a change has left something for [`reap`].
#[inline(always)]
pub fn next_to_free(_: Locked) -> Option<InodeId> {
    head().dying().get()
}
/// Whether a file waits to be freed. Whoever asks without the lock may hear of one that somebody else frees right now.
#[inline(always)]
pub fn is_any_dying() -> bool {
    head().dying().load().is_some()
}
/// Frees what the first dying file has, and then the file. Of a long one it frees only a part, so that nobody waits for the size of
/// somebody else's file, and the next step goes on. Whoever is ended before that leaves it to the next one that comes here. Answers
/// whether there is more to do.
#[inline(always)]
pub fn reap_step(edit: Edit, ms: f64) -> bool {
    let Some(inode) = head().dying().get() else {
        return false;
    };
    // Whoever has opened it since would have the next file of this row, and one that is free already would be the row of two.
    if !is_dying(inode) || inode.row().mode().is(Mode::FREE) {
        ground::broken(ground::Place::InodeStillInUse, inode.number());
    }
    if take_what_it_has(edit, inode, ms) {
        forget(edit, inode);
    }
    !head().dying().is(None)
}
/// The same as a function of its own, for those that do nothing else then.
#[inline(never)]
pub fn reap_apart(edit: Edit, ms: f64) -> bool {
    reap_step(edit, ms)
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
            free_pieces(edit, row.volume().get(), row.text().get());
            edit.set(row.text(), None);
            true
        }
        _ => empty(edit, inode, ms, None) == 0,
    }
}
/// The first dying file has nothing any more.
#[inline(always)]
fn forget(edit: Edit, inode: InodeId) {
    let row = inode.row();
    crate::memory_files::forget(edit, inode);
    tell_gone(*edit, inode);
    edit.set(row.mode(), Mode::FREE);
    edit.set(head().dying(), row.next_dying().get());
    edit.set(row.next_dying(), None);
    let volume = row.volume().get();
    if is_kept(volume) {
        // The disk Worker frees the row when it has written that the file is gone.
        return dirty_inode(edit, inode);
    }
    count_rows::<InodeId>(edit, volume, -1);
    free_inode(edit, inode);
}
/// Its row can be another file's. Of a saved file the disk Worker comes here long after its end, and nobody may have opened it since.
/// A directory has no table any more, whose pages nobody would give back.
#[inline(always)]
pub fn free_inode(edit: Edit, inode: InodeId) {
    let row = inode.row();
    if !row.opens().is(0) || !row.away().is(None) {
        ground::broken(ground::Place::InodeStillInUse, inode.number());
    }
    edit.set(row.next_free(), head().inode_free().get());
    edit.set(head().inode_free(), Some(inode));
}
