//! Preparation for build tools and tests. The receipt comes from the native CLI's own writer.

use crate::{synthesize_into, with_call};
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use wafflify::ProcessOptions;
use wafflify::interrupt::Profile;
use wafflify::lazy::TargetOrdinals;
use wafflify_cli::{check_cutoff, receipt_json};

fn prepare(input: &[u8], profile: Profile, notes: u32) -> Result<(Vec<u8>, String), String> {
    let mut options = ProcessOptions::default();
    options.interrupt.profile = profile;
    options.interrupt.store_notes = (notes != 0).then_some(notes);
    let result = wafflify::process(input, &options).map_err(|error| error.to_string())?;
    check_cutoff(
        result.cutoff_breaches,
        &format!("largest body {} bytes", result.largest_body_bytes),
    )?;
    let receipt = receipt_json(input, &result, profile).to_string();
    Ok((result.bytes, receipt))
}

/// The message is the receipt on success or a UTF-8 diagnostic on failure.
#[unsafe(no_mangle)]
pub extern "C" fn process(supervised: bool, notes: u32) -> bool {
    let profile = if supervised {
        Profile::Supervised
    } else {
        Profile::Ordinary
    };
    with_call(|call| {
        let input = core::mem::take(&mut call.input);
        match prepare(&input, profile, notes) {
            Ok((bytes, receipt)) => {
                call.output = bytes;
                call.message = receipt;
                true
            }
            Err(error) => {
                call.output.clear();
                call.message = error;
                false
            }
        }
    })
}

/// Synthesizes a companion for some functions of a prepared program. The input is the program and,
/// behind its `program_bytes`, their closure ordinals, each a little-endian `u32`. With `others`
/// the companion is for all functions but these.
#[unsafe(no_mangle)]
pub extern "C" fn synthesize_part(program_bytes: usize, others: bool) -> bool {
    with_call(|call| {
        let input = core::mem::take(&mut call.input);
        let (program, list) = input.split_at(program_bytes);
        let (words, _) = list.as_chunks();
        let ordinals: Vec<u32> = words.iter().copied().map(u32::from_le_bytes).collect();
        let targets = if others {
            TargetOrdinals::Except(&ordinals)
        } else {
            TargetOrdinals::Subset(&ordinals)
        };
        synthesize_into(call, program, targets)
    })
}
