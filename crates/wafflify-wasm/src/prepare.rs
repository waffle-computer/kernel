//! Preparation for build tools and tests. The receipt comes from the native CLI's own writer.

use crate::with_call;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use wafflify::ProcessOptions;
use wafflify::interrupt::Profile;
use wafflify_cli::{check_cutoff, receipt_json};

fn prepare(input: &[u8], profile: Profile) -> Result<(Vec<u8>, String), String> {
    let mut options = ProcessOptions::default();
    options.interrupt.profile = profile;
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
pub extern "C" fn process(supervised: bool) -> bool {
    let profile = if supervised {
        Profile::Supervised
    } else {
        Profile::Ordinary
    };
    with_call(|call| {
        let input = core::mem::take(&mut call.input);
        match prepare(&input, profile) {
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
