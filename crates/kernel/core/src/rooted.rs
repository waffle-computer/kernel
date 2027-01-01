//! Paths of the page that must not leave a directory. It is the root of the path and of every link in it, and no name leads into
//! another volume, as with `RESOLVE_IN_ROOT` and `RESOLVE_NO_XDEV` of Linux's `openat2`.
//!
//! The page is root in there. It stays root behind a link only when nobody else can have put that there: the link is root's, and so
//! are all directories on the way to it, which others cannot change. That is so for `/bin`, for example, when it leads to
//! `/usr/bin`. Behind any other link the page is the programs' user, because it can lead to what belongs to the system.
//!
//! That is the rule with `IS_ROOTED`. Without it the page only looks with [`Path::seen`], and it is root where the path leads word for
//! word, as in `rights.rs`, which makes the change then.
//!
//! The page has looked at the same path before, with [`Path::seen`], and decided what it wants. The call then has to find the same:
//! the same file, unchanged, by the same name in the same directory, or nothing there as before. Otherwise it changes nothing and says
//! `EAGAIN`, also when the path leads nowhere by now. Then the page looks once more, and what it finds is what its caller hears.
use crate::entries::may_change;
use crate::leaf::{Last, child_by, last_name, searched, without_slashes};
use crate::missed::{Missed, missing_here};
use crate::names::may_take;
use crate::path::{
    Miss, Name, Rule, SLASH, Walk, Who, above, count_link, lay_out_link, missing, same,
    size_of_link,
};
use crate::rights::{expect, is_only_roots, is_planted, is_roots, is_word_for_word};
use crate::stat::{Head64, Question};
use abi::layout::{ActsAs, Errno, FileType, mode_flag, path_how, store};
use abi::{Refusal, Small};
use ground::bytes::Bytes;
use ground::ids::{InodeId, Node};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, Asked, Side};
use ground::tables::store::head;

/// The bits of `path_how`.
#[derive(Clone, Copy)]
struct How(u32);
impl How {
    #[inline(always)]
    fn has(self, bit: u32) -> bool {
        self.0 & bit != 0
    }
}
#[derive(Clone, Copy)]
struct Rooted {
    top: InodeId,
    how: How,
    looks: bool,
}
impl Rule for Rooted {
    #[inline(always)]
    fn top(self, is_link: bool) -> Result<InodeId, Errno> {
        if is_link && self.how.has(path_how::LINKS_RELATIVE) {
            Err(Errno::EACCES)
        } else {
            Ok(self.top)
        }
    }
    #[inline(always)]
    fn above(self, quiet: Option<Quiet>, at: InodeId) -> Result<InodeId, Miss> {
        if at == self.top {
            Ok(at)
        } else {
            above(quiet, at)
        }
    }
    #[inline(always)]
    fn enter(self, child: InodeId) -> Result<(), Errno> {
        let is_outside = !child.row().volume().is(self.top.row().volume().get());
        if is_outside && self.how.has(path_how::ONE_VOLUME) {
            Err(Errno::EXDEV)
        } else {
            Ok(())
        }
    }
    #[inline(always)]
    fn behind(self, who: Who, from: InodeId, link: InodeId) -> Result<Who, Errno> {
        if self.how.has(path_how::LINKS_NONE) {
            return Err(Errno::ELOOP);
        }
        // Otherwise it stays root for the way, and only the end counts, see `Path::who_at`.
        let is_rooted = self.how.has(path_how::IS_ROOTED);
        if !is_rooted || is_roots(link) && self.is_only_roots_down_to(from) {
            Ok(who)
        } else {
            Ok(Who::PROGRAMS)
        }
    }
    #[inline(always)]
    fn missing(self, area: &Area, directory: InodeId, name: Name, _: bool) -> Refusal {
        if self.looks {
            missing_here(area, directory, name)
        } else {
            missing(area, directory, name)
        }
    }
}
impl Rooted {
    /// Whether nobody but root can have given anything on the way to this directory its name.
    #[inline(always)]
    fn is_only_roots_down_to(self, directory: InodeId) -> bool {
        let mut at = directory;
        while is_only_roots(at) {
            if at == self.top {
                return true;
            }
            let Some(parent) = at.row().parent().get().filter(|&parent| parent != at) else {
                return false;
            };
            at = parent;
        }
        false
    }
}

/// The last name of a path as [`resolve`] has laid it out.
#[derive(Clone, Copy)]
struct Named {
    bytes: u32,
    by_programs: bool,
}
impl Named {
    #[inline(always)]
    fn from_small(small: u32) -> Named {
        Named {
            bytes: small >> 1,
            by_programs: small & 1 != 0,
        }
    }
}
impl Small for Named {
    #[inline(always)]
    fn small(self) -> u32 {
        self.bytes << 1 | self.by_programs as u32
    }
}
/// Whether the page has said that the path must not leave its directory.
#[inline(always)]
pub fn is_rooted(asked: &Asked) -> bool {
    How(asked.how().get()).has(path_how::IS_ROOTED)
}
/// The path of a question that is laid out already, as a name in the directory that it leads to. Answers that directory too.
#[inline(always)]
pub fn rooted(
    quiet: Quiet,
    area: &'static Area,
    asked: &'static Asked,
    question: Question,
    is_aside: bool,
) -> Result<(InodeId, Question), Refusal> {
    let acts = area.acts_as().get().unwrap_or(ActsAs::User);
    let (directory, named) = resolve(quiet, area, asked, acts, question.bytes).unpack()?;
    let Named { bytes, by_programs } = Named::from_small(named);
    let path = area.path(Side::First);
    if is_aside {
        area.aside().take(path.part(0, bytes));
    }
    let question = Question {
        who: if by_programs {
            Who::PROGRAMS
        } else {
            Who::ROOT
        },
        start: Node::Stored(directory),
        bytes,
        follow: false,
        path: Head64::at(path).cut(bytes),
        ..question
    };
    Ok((directory, question))
}
#[inline(never)]
fn resolve(
    quiet: Quiet,
    area: &'static Area,
    asked: &'static Asked,
    acts: ActsAs,
    bytes: u32,
) -> Packed<Result<(InodeId, u32), Refusal>> {
    let path = Path {
        area,
        asked,
        looks: false,
    };
    let end = path
        .end(quiet, bytes)
        .map_err(|refusal| since_seen(asked, refusal));
    let named = |end: End| Ok((end.directory, end.named(area, asked, acts)?.small()));
    Packed::new(end.and_then(named))
}
/// Where the page has seen an end of the path, it leads elsewhere when it can't be followed any more.
#[inline(always)]
fn since_seen(asked: &Asked, refusal: Refusal) -> Refusal {
    match refusal {
        Refusal::Errno(_) if !asked.parent().is(0) => Errno::EAGAIN.into(),
        _ => refusal,
    }
}
/// What a path ends in.
#[derive(Clone, Copy)]
pub struct End {
    pub directory: InodeId,
    pub found: Option<InodeId>,
    /// Where it was read. A directory that has no name there has an empty one.
    pub name: &'static Bytes,
    pub who: Who,
    /// The path itself says this name, and no link.
    pub is_own_name: bool,
    /// Something behind the name asks for a directory.
    pub has_slash: bool,
    /// The name is not the last one of the path. It is missing, so the path goes no further.
    pub is_short: bool,
}
#[derive(Clone, Copy)]
pub struct Path {
    area: &'static Area,
    asked: &'static Asked,
    /// The page only looks. It wants to know which name is missing, and brings none for that.
    looks: bool,
}
impl Path {
    /// What the page finds at a path that is laid out, before it decides what to do there.
    #[inline(always)]
    pub fn seen(
        quiet: Quiet,
        area: &'static Area,
        asked: &'static Asked,
        bytes: u32,
    ) -> Result<End, Refusal> {
        let path = Path {
            area,
            asked,
            looks: true,
        };
        path.end(quiet, bytes)
    }
    /// For whom the page acts at the name that begins at `from` and is in this directory. `who` has followed the path until there.
    /// Without `IS_ROOTED` the page is the programs' user behind any link.
    #[inline(always)]
    fn who_at(
        self,
        top: InodeId,
        who: Who,
        directory: InodeId,
        from: u32,
        is_own_name: bool,
    ) -> Result<Who, Refusal> {
        let Path { area, asked, looks } = self;
        if !looks || is_rooted(asked) {
            return Ok(who);
        }
        // The path is still laid out, unless a link says the name.
        if is_own_name && is_word_for_word(area.path(Side::First), from, top, directory)? {
            Ok(who)
        } else {
            Ok(Who::PROGRAMS)
        }
    }
    #[inline(always)]
    fn end(self, quiet: Quiet, own: u32) -> Result<End, Refusal> {
        let Path { area, asked, looks } = self;
        let how = How(asked.how().get());
        // No page works in `/proc` this way.
        let Some(Node::Stored(top)) = asked.from().get() else {
            return Err(Errno::EXDEV.into());
        };
        keeps_name(asked)?;
        let rule = Rooted { top, how, looks };
        let path = area.path(Side::First);
        let (mut start, mut bytes) = (top, own);
        let mut who = if how.has(path_how::AS_USER) {
            Who::PROGRAMS
        } else {
            Who::ROOT
        };
        let mut is_own_name = true;
        let mut has_slash = false;
        loop {
            let end = without_slashes(path, bytes);
            let from = last_name(path, end);
            has_slash |= bytes > 0 && path.byte(bytes - 1) == SLASH;
            let mut parent = start;
            if from > 1 {
                if looks {
                    Missed::forget(area);
                }
                let mut walk = Walk::new(area, who, rule, Some(quiet));
                let led = walk.follow_stored(Node::Stored(start), from - 1, true);
                who = walk.who;
                parent = match led {
                    Ok(parent) => parent,
                    Err(Miss::Refused(refusal)) => {
                        let missed = match refusal {
                            Refusal::Errno(Errno::ENOENT) if looks => Missed::of(area),
                            _ => None,
                        };
                        let missed = missed.ok_or(refusal)?;
                        let is_own_name = is_own_name && !missed.is_in_link;
                        let at = missed.name.text.place().wrapping_sub(path.place());
                        return Ok(End {
                            directory: missed.directory,
                            found: None,
                            name: missed.name.text,
                            who: self.who_at(top, who, missed.directory, at, is_own_name)?,
                            is_own_name,
                            has_slash,
                            is_short: true,
                        });
                    }
                    Err(miss @ Miss::Torn) => return Err(miss.when_quiet()),
                    Err(Miss::UnderLock) => return Err(Errno::EXDEV.into()),
                };
            }
            let name = path.part(from, end - from);
            let last = Last::of(name);
            let is_itself = matches!(last, Last::Nothing | Last::Here);
            let directory = if is_itself && stands_for_folder(parent) {
                parent
            } else {
                match searched(parent, who)? {
                    Node::Stored(directory) => directory,
                    // The root of `/proc` has a row like every directory. What is in it has none.
                    Node::Computed(_) if is_itself => parent,
                    Node::Computed(_) => return Err(Errno::EXDEV.into()),
                }
            };
            let there = End {
                directory,
                found: None,
                name,
                who: self.who_at(top, who, directory, from, is_own_name)?,
                is_own_name,
                has_slash,
                is_short: false,
            };
            let itself = |directory| End {
                directory,
                found: Some(directory),
                name: path.part(0, 0),
                ..there
            };
            let found = match last {
                Last::Nothing | Last::Here => return Ok(itself(directory)),
                Last::Above => {
                    let above = rule
                        .above(Some(quiet), directory)
                        .map_err(Miss::when_quiet)?;
                    return Ok(itself(above));
                }
                Last::Name(name) => child_by(quiet, rule, area, directory, name)?,
            };
            let Some(child) = found else {
                return Ok(there);
            };
            let there = End { found, ..there };
            if let Err(errno) = rule.enter(child) {
                let is_taken = how.has(path_how::TAKES_NAME);
                return Err(if is_taken { Errno::EBUSY } else { errno }.into());
            }
            let is_link = child.row().mode().get().is(FileType::Link);
            if !is_link || !how.has(path_how::FOLLOWED) {
                return Ok(there);
            }
            count_link(area)?;
            who = rule.behind(who, directory, child)?;
            bytes = size_of_link(child).ok_or(Errno::ENOENT)?;
            lay_out_link(area, child, bytes, area.path(Side::First));
            is_own_name = false;
            start = if path.byte(0) == SLASH {
                rule.top(true)?
            } else {
                directory
            };
        }
    }
}
/// Whether this directory stands for a folder of the computer. The page takes that away by its row. For what is in there it has no calls.
#[inline(always)]
fn stands_for_folder(directory: InodeId) -> bool {
    directory.row().mode().get().has(mode_flag::OUTSIDE)
}
/// Whether every directory is still where the page has seen it, when it asks for that.
#[inline(always)]
pub fn keeps_name(asked: &Asked) -> Result<(), Errno> {
    if How(asked.how().get()).has(path_how::KEEPS_NAME) && !head().moved().is(asked.moved().get()) {
        return Err(Errno::EAGAIN);
    }
    Ok(())
}
impl End {
    /// For whom the page may change the file. It can have more names than this one.
    #[inline(always)]
    pub fn owner(self, asked: &Asked) -> Who {
        let Some(file) = self.found else {
            return self.who;
        };
        let is_link = file.row().mode().get().is(FileType::Link);
        if is_link && !is_rooted(asked) || is_planted(self.directory, file) {
            Who::PROGRAMS
        } else {
            self.who
        }
    }
    /// Whether the page may change the names in the directory as it wants to: give this one away, or a file to it.
    #[inline(always)]
    pub fn may_change_name(self) -> Result<(), Errno> {
        match self.found {
            Some(file) => may_take(self.who, self.directory, file),
            None => may_change(self.who, self.directory.row()),
        }
    }
    /// Looks whether that is what the page has seen, and for whom it acts there. Then it lays the name out.
    #[inline(always)]
    fn named(
        self,
        area: &'static Area,
        asked: &'static Asked,
        acts: ActsAs,
    ) -> Result<Named, Refusal> {
        let End {
            directory,
            found,
            name,
            who,
            ..
        } = self;
        self.is_as_seen(asked)?;
        let by_programs = match acts {
            ActsAs::User => true,
            // The page has made something for the user, and now gives it a name there as root.
            ActsAs::ForUser => {
                if who == Who::ROOT {
                    return Err(Errno::EAGAIN.into());
                }
                self.may_change_name()?;
                false
            }
            ActsAs::File if found.is_some_and(|file| is_planted(directory, file)) => {
                return Err(Errno::ENOTCAPABLE.into());
            }
            ActsAs::Itself | ActsAs::Name | ActsAs::File | ActsAs::Owned => {
                if who != Who::ROOT {
                    return Err(Errno::ENOTCAPABLE.into());
                }
                false
            }
        };
        asked.led().put(Some(directory));
        let path = area.path(Side::First);
        if name.is_empty() {
            path.put_byte(0, b'.');
        } else {
            path.take(name);
        }
        Ok(Named {
            bytes: name.len().max(1),
            by_programs,
        })
    }
    #[inline(always)]
    fn is_as_seen(self, asked: &Asked) -> Result<(), Refusal> {
        let is_new = asked.how().get() & path_how::IS_NEW != 0;
        let is_there = asked.parent().is(0) || self.is_at_end(asked);
        if !is_there || is_new && self.found.is_some() || expect(asked, self.found).is_err() {
            return Err(Errno::EAGAIN.into());
        }
        Ok(())
    }
    /// A link can lead to another name of the same file, or to another one that is missing in the same directory.
    #[inline(always)]
    fn is_at_end(self, asked: &Asked) -> bool {
        let (name, seen) = (self.name, asked.name());
        self.directory.row().file().get() & !store::ON_DISK == asked.parent().get()
            && name.len() == seen.len()
            && same(name, seen)
    }
}
