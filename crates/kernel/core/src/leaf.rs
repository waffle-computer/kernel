//! The end of a path: its last name, and the directory that this name is in. For the calls that make, move and remove names. They
//! look at it with the lock, and then no name changes.
use crate::outside;
use crate::path::*;
use crate::proc;
use crate::stat::Question;
use abi::Refusal;
use abi::layout::{Errno, FileType, may, mode_flag};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::ids::{EntryId, InodeId, Node, ProcId, Slot};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, Side};
use ground::tables::processes::{Gid, Uid};

/// What a path ends with.
#[derive(Clone, Copy)]
pub enum Last {
    /// The path has only slashes.
    Nothing,
    /// `.`
    Here,
    /// `..`
    Above,
    Name(Name<'static>),
}
#[derive(Clone, Copy)]
pub struct Leaf {
    /// The directory. Whoever asks may search it.
    pub parent: Node,
    pub last: Last,
    /// Where the path ends without the slashes behind the last name.
    end: u32,
    /// There is a slash behind the name, which asks for a directory.
    pub has_slash: bool,
}
impl Leaf {
    /// Of a path that is laid out in the Worker's area. The name stays there until the next one is.
    #[inline(always)]
    pub fn of(quiet: Quiet, question: Question) -> Result<Leaf, Refusal> {
        let Question {
            area,
            who,
            thread,
            start,
            bytes,
            ..
        } = question;
        Leaf::at(quiet, area, thread.home().get(), who, start, bytes)
    }
    /// The same for whoever looks for `who`. `looks` is the process that asks.
    #[inline(always)]
    pub fn at(
        quiet: Quiet,
        area: &'static Area,
        looks: Slot,
        who: Who,
        start: Node,
        bytes: u32,
    ) -> Result<Leaf, Refusal> {
        let path = area.path(Side::First);
        let end = without_slashes(path, bytes);
        let from = last_name(path, end);
        let parent = parent_of(quiet, area, looks, who.uid, who.gid, start, from).unpack();
        if parent.is_err_and(|refusal| refusal == Refusal::Outside) {
            // The walk has not seen the last name. The slash before that is there again.
            outside::add(area, path.part(from - 1, bytes - (from - 1)))?;
        }
        let parent = parent?;
        Ok(Leaf {
            parent,
            last: Last::of(path.part(from, end - from)),
            end,
            has_slash: end < bytes,
        })
    }
    /// Only stored names can change. For an existing entry in /proc the caller supplies the error.
    #[inline(always)]
    pub fn in_store(
        self,
        quiet: Quiet,
        question: Question,
        there: impl FnOnce(ProcId, ProcId) -> Errno,
    ) -> Result<InodeId, Refusal> {
        match self.parent {
            Node::Stored(inode) => Ok(inode),
            Node::Computed(parent) => Err(there(parent, self.proc_file(quiet, question)?).into()),
        }
    }
    /// Look up a name in a computed directory without following the final link. A slash may
    /// require a directory, but the caller decides when that check takes precedence.
    #[inline(always)]
    pub fn proc_file(self, quiet: Quiet, question: Question) -> Result<ProcId, Refusal> {
        let Question {
            area,
            who: Who { uid, gid },
            thread,
            start,
            ..
        } = question;
        let looks = thread.home().get();
        count_links_anew(area);
        let walked = walk_all(quiet, area, looks, uid, gid, start, self.end, false);
        match walked.unpack()?.named() {
            Node::Computed(file) => Ok(file),
            Node::Stored(_) => Err(Errno::EPERM.into()),
        }
    }
}
impl Last {
    #[inline(always)]
    pub fn of(name: &'static Bytes) -> Last {
        if name.is_empty() {
            return Last::Nothing;
        }
        match Dots::of(name) {
            Dots::Here => Last::Here,
            Dots::Above => Last::Above,
            Dots::Neither => Last::Name(Name::new(name)),
        }
    }
}
/// The entry of a directory with this name, if there is one. `Needs` when the name may be on disk, and `FromPage` when it may still
/// come.
#[inline(always)]
pub fn entry_of(edit: Edit, parent: InodeId, name: Name) -> Result<Option<EntryId>, Refusal> {
    entry_with(edit.quiet(), edit.worker().area(), parent, name)
}
/// What this name leads to there.
#[inline(always)]
pub fn child_with(
    quiet: Quiet,
    area: &Area,
    parent: InodeId,
    name: Name,
) -> Result<Option<InodeId>, Refusal> {
    child_by(quiet, Everywhere, area, parent, name)
}
/// The same for a walk with this rule, which says what it means that there is no such name.
#[inline(always)]
pub fn child_by(
    quiet: Quiet,
    rule: impl Rule,
    area: &Area,
    parent: InodeId,
    name: Name,
) -> Result<Option<InodeId>, Refusal> {
    Ok(entry_by(quiet, rule, area, parent, name)?.map(child_of))
}
/// Only for a live name looked up under the lock. A speculative walk can see a torn entry.
#[inline(always)]
pub fn child_of(entry: EntryId) -> InodeId {
    entry
        .row()
        .child()
        .get()
        .unwrap_or_else(|| ground::broken(ground::Place::EntryWithoutChild, entry.number()))
}
#[inline(always)]
pub fn entry_with(
    quiet: Quiet,
    area: &Area,
    parent: InodeId,
    name: Name,
) -> Result<Option<EntryId>, Refusal> {
    entry_by(quiet, Everywhere, area, parent, name)
}
/// The same for a walk with this rule.
#[inline(always)]
pub fn entry_by(
    quiet: Quiet,
    rule: impl Rule,
    area: &Area,
    parent: InodeId,
    name: Name,
) -> Result<Option<EntryId>, Refusal> {
    if name.text.len() > LONGEST_NAME {
        return Err(Errno::ENAMETOOLONG.into());
    }
    let entry = name.find(parent).map_err(Miss::when_quiet)?;
    if entry.is_some() {
        return Ok(entry);
    }
    check_disk(Some(quiet), area, parent, name.hash).map_err(Miss::when_quiet)?;
    match rule.missing(area, parent, name, true) {
        Refusal::Errno(Errno::ENOENT) => Ok(None),
        elsewhere => Err(elsewhere),
    }
}

/// The directory that a path without its last name leads to. That name begins at `name`.
#[inline(never)]
fn parent_of(
    quiet: Quiet,
    area: &'static Area,
    looks: Slot,
    uid: Uid,
    gid: Gid,
    start: Node,
    name: u32,
) -> Packed<Result<Node, Refusal>> {
    let parent = match name {
        0 => Ok(Ending::File(start)),
        1 => Ok(Ending::File(Node::ROOT)),
        // Without the slash before the name, which the walk puts there again.
        _ => walk_all(quiet, area, looks, uid, gid, start, name - 1, true)
            .unpack()
            .map(Goal::ending),
    };
    Packed::new(parent.and_then(|parent| match parent {
        Ending::File(Node::Stored(parent)) => searched(parent, Who { uid, gid }),
        Ending::File(directory @ Node::Computed(file)) => {
            proc::may_search(quiet, uid, file)?;
            Ok(directory)
        }
        Ending::Nameless(_) => Err(Errno::ENOTDIR.into()),
    }))
}
/// The directory, when it is one that `who` may search. The root of `/proc` is the only one there that is in the store.
#[inline(always)]
pub fn searched(directory: InodeId, who: Who) -> Result<Node, Refusal> {
    let row = directory.row();
    let mode = row.mode().get();
    if !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR.into());
    }
    // A walk stops there. Only the page begins at a directory by its row, and it has no calls for a folder.
    if mode.has(mode_flag::OUTSIDE) {
        return Err(Errno::ENOTSUP.into());
    }
    if !who.may(row, mode, may::SEARCH) {
        return Err(Errno::EACCES.into());
    }
    Ok(if mode.has(mode_flag::NAMES_COMPUTED) {
        Node::Computed(ProcId::TOP)
    } else {
        Node::Stored(directory)
    })
}
#[inline(always)]
pub fn without_slashes(path: &Bytes, mut end: u32) -> u32 {
    while end > 1 && path.byte(end - 1) == SLASH {
        end -= 1;
    }
    end
}
/// Where the last name before `end` begins.
#[inline(always)]
pub fn last_name(path: &Bytes, end: u32) -> u32 {
    let mut from = end;
    while from > 0 && path.byte(from - 1) != SLASH {
        from -= 1;
    }
    from
}
