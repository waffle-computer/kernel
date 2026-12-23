//! Which line of the source an access comes from. The compiler puts many functions into one, so the name that a function has in
//! the module says little about it. The line tables say for each instruction which line it was, and what that was put into.
use addr2line::Context;
use gimli::{Dwarf, EndianSlice, Error, LittleEndian};
use std::collections::HashMap;

type Bytes<'a> = EndianSlice<'a, LittleEndian>;
/// Sections of a module by their names.
pub type Sections<'a> = HashMap<&'a str, &'a [u8]>;
/// How the names of the sections begin that only a debugger needs.
pub const DEBUG: &str = ".debug_";
/// All files of the core are below this, and it isn't said again.
const ROOT: &str = "crates/kernel/";
/// Every access goes through this crate, so its lines are the least interesting ones.
const GROUND: &str = "ground/";

/// Where an access stands in the source.
#[derive(Default)]
pub struct Place {
    /// The file and the line that ask for it, outside of `ground` where there is one.
    pub line: String,
    /// The functions around it, the innermost first.
    pub within: Vec<String>,
}
pub struct Lines<'a>(Context<Bytes<'a>>);
impl<'a> Lines<'a> {
    pub fn of(sections: &Sections<'a>) -> Result<Lines<'a>, Error> {
        let dwarf = Dwarf::load(|id| {
            let bytes = sections.get(id.name()).copied().unwrap_or_default();
            Ok::<_, Error>(EndianSlice::new(bytes, LittleEndian))
        })?;
        Ok(Lines(Context::from_dwarf(dwarf)?))
    }
    /// `offset` counts from the start of the code section.
    pub fn place(&self, offset: u64) -> Result<Place, Error> {
        let mut frames = self.0.find_frames(offset).skip_all_loads()?;
        let mut place = Place::default();
        while let Some(frame) = frames.next()? {
            if let Some(name) = frame.function {
                place.within.push(plain(&name.demangle()?));
            }
            let Some(location) = frame.location else {
                continue;
            };
            let Some((_, file)) = location.file.and_then(|file| file.split_once(ROOT)) else {
                continue;
            };
            if place.line.is_empty() || place.line.starts_with(GROUND) {
                place.line = format!("{file}:{}", location.line.unwrap_or_default());
            }
        }
        Ok(place)
    }
}
/// How the crates of the core are called in names. The one with the calls is only `kernel`.
fn is_crate(part: &str) -> bool {
    part.starts_with("waffle_kernel_") || part == "kernel"
}
/// A name without its crate, its types and the closures in it: `<kernel::reads::Reader>::copy::{closure#0}` is
/// `reads::Reader::copy`.
fn plain(name: &str) -> String {
    let mut depth = 0;
    let mut text = String::new();
    for letter in name.strip_prefix('<').unwrap_or(name).chars() {
        match letter {
            '<' => depth += 1,
            '>' if depth > 0 => depth -= 1,
            '>' => {}
            _ if depth == 0 => text.push(letter),
            _ => {}
        }
    }
    let parts = text.split("::").filter(|part| !part.is_empty());
    parts
        .filter(|part| !part.starts_with('{') && !is_crate(part))
        .collect::<Vec<_>>()
        .join("::")
}

#[cfg(test)]
mod tests {
    use super::plain;

    #[test]
    fn a_name_is_the_one_in_the_source() {
        for (name, said) in [
            ("kernel::calls::mask", "calls::mask"),
            (
                "<kernel::reads::Reader>::copy::{closure#0}",
                "reads::Reader::copy",
            ),
            (
                "<waffle_kernel_ground::word::Word<i32>>::add_one",
                "word::Word::add_one",
            ),
            (
                "waffle_kernel_ground::lock::with::<u32, waffle_kernel_abi::Stop>",
                "lock::with",
            ),
            ("mask", "mask"),
        ] {
            assert_eq!(plain(name), said);
        }
    }
}
