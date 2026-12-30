//! The name that a walk of the page has missed. A program asks the page for one that may still come. The page itself brings those, so
//! for it a name that isn't in memory or on the disk is missing. It wants to know which one that is, and in what directory.
//!
//! The note is in the Worker's area, in the words that say to the page what a program has missed. A call has only one of the two.
use crate::needs::Need;
use crate::path::Name;
use abi::Refusal;
use abi::layout::{Errno, Wants};
use ground::ids::InodeId;
use ground::tables::area::{Area, PATH_ROOM, Side};

#[derive(Clone, Copy)]
pub struct Missed {
    pub directory: InodeId,
    pub name: Name<'static>,
    /// A link on the way says it, and not the path itself.
    pub is_in_link: bool,
}
impl Missed {
    /// Another walk begins.
    #[inline(always)]
    pub fn forget(area: &Area) {
        area.wanted().of().put(None);
    }
    /// What the walk since then has noted, if a name was missing.
    #[inline(always)]
    pub fn of(area: &'static Area) -> Option<Missed> {
        let wanted = area.wanted();
        let directory = wanted.of().get()?;
        let place = wanted.text().get() - area.path(Side::First).place();
        let is_in_link = place >= PATH_ROOM;
        let (side, from) = if is_in_link {
            (Side::Second, place - PATH_ROOM)
        } else {
            (Side::First, place)
        };
        Some(Missed {
            directory,
            name: Name::new(area.path(side).part(from, wanted.length().get())),
            is_in_link,
        })
    }
}
/// Why the page misses a name, which this notes.
#[inline(always)]
pub fn missing_here(area: &Area, directory: InodeId, name: Name) -> Refusal {
    if directory.row().is_absent().get() {
        return Need::Names(directory).note(area);
    }
    let wanted = area.wanted();
    wanted.what().put(Wants::Name);
    wanted.of().put(Some(directory));
    wanted.text().put(name.text.place());
    wanted.length().put(name.text.len());
    Errno::ENOENT.into()
}
