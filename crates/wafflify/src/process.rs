//! The one entry point for a guest module (S4 §4.1): admission, the fork transform when the
//! module imports `wafflify.suspend`, then interrupt instrumentation.
//!
//! The fork transform encodes its module once. The interrupt pass then splices that encoding, as
//! it splices any module, and moves the fork pass's branch hints to their instructions' new
//! offsets, so the hints ship. It reads them from the transform's list, never from a custom
//! section, so the composition does not depend on how the transform shapes its code (§4.8).

use crate::abi;
use crate::functions::FunctionMap;
use crate::interrupt::{self, InterruptError, InterruptOptions, InterruptStats};
use crate::rewind_map::FinalizeParams;
use crate::transform::{
    self, Breach, TransformError, TransformOptions, TransformStats, Transformed, over_cutoff,
};
use alloc::collections::BTreeSet;
use alloc::vec::Vec;
use wasmparser::{Parser, Payload, TypeRef};

#[derive(Clone, Copy, Debug, Default)]
pub struct ProcessOptions {
    pub transform: TransformOptions,
    pub interrupt: InterruptOptions,
}

#[derive(Debug)]
pub enum ProcessError {
    /// The fork transform refused the module or failed.
    Fork(TransformError),
    /// The interrupt pass refused the module.
    Interrupt(InterruptError),
}

impl core::fmt::Display for ProcessError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            ProcessError::Fork(error) => write!(f, "fork transform: {error}"),
            ProcessError::Interrupt(error) => write!(f, "{error}"),
        }
    }
}

pub struct Processed {
    pub bytes: Vec<u8>,
    /// What the fork transform did, when the module imports the intrinsic.
    pub fork: Option<TransformStats>,
    pub interrupt: InterruptStats,
    /// Where each output function came from: the input's defined functions and their rewind
    /// copies.
    pub functions: FunctionMap,
    /// The output's largest function body, in encoded bytes.
    pub largest_body_bytes: usize,
    /// Bodies over the optimizing tier's cutoff
    /// ([`OPTIMIZING_TIER_MAX_BODY_BYTES`](crate::OPTIMIZING_TIER_MAX_BODY_BYTES)) that the
    /// transform's rules allow none to be: the fork transform's breaches, and every body that
    /// instrumentation pushes over the cutoff. Instrumentation keeps the bodies it reads in their
    /// order, between its helpers and its wrappers, so each body it read keeps the verdict it had:
    /// a body already over the cutoff, such as a non-fork module's input body, stays allowed. The
    /// transform's exemption for functions with too many values to outline is not carried: such a
    /// body that instrumentation pushes over the cutoff counts as a breach.
    pub cutoff_breaches: u32,
    /// The function of the largest of them, with the size of its largest body in the output. That
    /// body can be another one than the breach: a fork transform's normal body may be over the
    /// cutoff. A breach in a function that a pass generated, which comes from no input function,
    /// is only counted.
    pub largest_breach: Option<Breach>,
    /// Input functions with a body the transform sized ([`Transformed::targets`]) over its
    /// limit in the output: one the transform could not cut under it, such as a body whose code
    /// is all inside a `try_table`.
    pub functions_over_target: u32,
}

/// Processes one module.
pub fn process(bytes: &[u8], options: &ProcessOptions) -> Result<Processed, ProcessError> {
    if !imports_suspend(bytes) {
        let instrumented = interrupt::instrument(bytes, &options.interrupt, &[])
            .map_err(ProcessError::Interrupt)?;
        return Ok(Processed::measured(
            bytes,
            instrumented.bytes,
            None,
            instrumented.stats,
            instrumented.functions,
        ));
    }
    let transformed = fork_transform(bytes, options)?;
    let finalize = transformed.rewind_map.as_ref().map(|draft| {
        move |params: FinalizeParams, shift: &dyn Fn(u32) -> u32| {
            interrupt::finalize_map(draft, params, shift)
        }
    });
    let instrumented = interrupt::instrument_transformed(
        &transformed.bytes,
        &options.interrupt,
        &transformed.hints,
        finalize
            .as_ref()
            .map(|finalize| finalize as &interrupt::FinalizeMap<'_>),
    )
    .map_err(ProcessError::Interrupt)?;
    let helpers = instrumented.stats.helpers;
    let over_target = over_target(&transformed, &instrumented.bytes, helpers);
    let mut interrupt = instrumented.stats;
    interrupt.input_bytes = bytes.len();
    Ok(Processed {
        functions_over_target: over_target,
        ..Processed::measured(
            &transformed.bytes,
            instrumented.bytes,
            Some(transformed.stats),
            interrupt,
            instrumented.functions.after(&transformed.functions),
        )
    })
}

impl Processed {
    /// Measures the output's bodies against the ones instrumentation read.
    fn measured(
        before: &[u8],
        bytes: Vec<u8>,
        fork: Option<TransformStats>,
        interrupt: InterruptStats,
        functions: FunctionMap,
    ) -> Processed {
        let before = body_sizes(before);
        let after = body_sizes(&bytes);
        let pushed_over: Vec<usize> = after[interrupt.helpers as usize..]
            .iter()
            .enumerate()
            .filter(|&(position, &size)| {
                over_cutoff(size) && !over_cutoff(before.get(position).copied().unwrap_or(0))
            })
            .map(|(position, _)| interrupt.helpers as usize + position)
            .collect();
        let breaches = fork.as_ref().map_or(0, |stats| stats.cutoff_breaches);
        let refused = breaches + pushed_over.len() as u32;
        let transformed = fork.as_ref().and_then(|stats| stats.largest_breach);
        let largest_breach = (refused > 0)
            .then(|| largest_breach(&bytes, &after, &functions, &pushed_over, transformed))
            .flatten();
        Processed {
            bytes,
            fork,
            interrupt,
            functions,
            largest_body_bytes: after.iter().copied().max().unwrap_or(0),
            cutoff_breaches: refused,
            largest_breach,
            functions_over_target: 0,
        }
    }
}

/// The largest breach by its size in the output, whose bodies are `after`: one that
/// instrumentation pushed over the cutoff, or the one that the fork transform found.
fn largest_breach(
    output: &[u8],
    after: &[usize],
    functions: &FunctionMap,
    pushed_over: &[usize],
    transformed: Option<Breach>,
) -> Option<Breach> {
    let imported = imported_functions(output);
    let source = |position: usize| functions.source(imported + position as u32);
    let body = |position: usize| {
        let function = source(position)?;
        let bytes = after[position];
        Some(Breach { bytes, function })
    };
    // The transform measured its breach before instrumentation made it larger.
    let grown = transformed.and_then(|breach| {
        (0..after.len())
            .filter_map(body)
            .filter(|body| body.function == breach.function)
            .max()
    });
    pushed_over
        .iter()
        .copied()
        .filter_map(body)
        .chain(grown)
        .max()
}

/// How many functions a module imports.
fn imported_functions(bytes: &[u8]) -> u32 {
    let imports = Parser::new(0)
        .parse_all(bytes)
        .find_map(|payload| match payload {
            Ok(Payload::ImportSection(reader)) => Some(reader),
            _ => None,
        });
    let Some(imports) = imports else {
        return 0;
    };
    let imports = imports.into_imports().flatten();
    imports
        .filter(|import| matches!(import.ty, TypeRef::Func(_) | TypeRef::FuncExact(_)))
        .count() as u32
}

/// The fork transform exactly as [`process`] runs it, sizing every body with what
/// instrumentation adds to it, for tests that compare against it.
#[doc(hidden)]
pub fn fork_transform(bytes: &[u8], options: &ProcessOptions) -> Result<Transformed, ProcessError> {
    transform::transform_before(bytes, &options.transform, Some(&options.interrupt))
        .map_err(ProcessError::Fork)
}

/// The input functions with a body the transform sized over its limit in `instrumented`, which has
/// `helpers` bodies before the transform's.
fn over_target(transformed: &Transformed, instrumented: &[u8], helpers: u32) -> u32 {
    let after = &body_sizes(instrumented)[helpers as usize..];
    let functions: BTreeSet<u32> = transformed
        .targets
        .iter()
        .filter(|target| after[target.body as usize] > target.bytes as usize)
        .map(|target| target.position)
        .collect();
    functions.len() as u32
}

/// Every defined function's encoded body size, in code section order, of a module that
/// validated or that the passes wrote.
fn body_sizes(bytes: &[u8]) -> Vec<usize> {
    Parser::new(0)
        .parse_all(bytes)
        .filter_map(|payload| match payload {
            Ok(Payload::CodeSectionEntry(body)) => {
                let range = body.range();
                Some((range.end - range.start) as usize)
            }
            _ => None,
        })
        .collect()
}

/// Whether the module imports `wafflify.suspend`. A module that doesn't parse doesn't: the
/// interrupt pass names what is wrong with it.
pub fn imports_suspend(bytes: &[u8]) -> bool {
    for payload in Parser::new(0).parse_all(bytes) {
        let Ok(payload) = payload else {
            return false;
        };
        let Payload::ImportSection(reader) = payload else {
            continue;
        };
        return reader.into_imports().flatten().any(|import| {
            import.module == abi::INTRINSIC_MODULE && import.name == abi::SUSPEND_IMPORT
        });
    }
    false
}
