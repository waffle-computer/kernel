//! Validation of modules and single operators.
//!
//! Builds that prepare programs let `wasmparser` check every proposal it knows, and name the
//! proposal in its error. The build that only synthesizes companions reads programs this crate
//! already admitted. It checks each operator with the same `wasmparser` rules, but links only the
//! rules of the proposals in [`FEATURES`](crate::interrupt::FEATURES) and refuses the others.

use crate::module::ScanError;
use wasmparser::{FuncValidator, Operator, ValidatorResources, WasmFeatures};

/// Validates the next operator of a body.
#[cfg(feature = "every-proposal")]
pub fn operator(
    validator: &mut FuncValidator<ValidatorResources>,
    offset: u64,
    op: &Operator<'_>,
) -> Result<(), ScanError> {
    Ok(validator.op(offset, op)?)
}

/// Validates a whole module.
#[cfg(feature = "every-proposal")]
pub fn module(bytes: &[u8], features: WasmFeatures) -> Result<(), ScanError> {
    wasmparser::Validator::new_with_features(features).validate_all(bytes)?;
    Ok(())
}

/// Validates the next operator of a body.
#[cfg(not(feature = "every-proposal"))]
pub fn operator(
    validator: &mut FuncValidator<ValidatorResources>,
    offset: u64,
    op: &Operator<'_>,
) -> Result<(), ScanError> {
    use wasmparser::VisitOperator;

    let mut visitor = validator.simd_visitor(offset);
    macro_rules! check {
        ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
            match op {
                $(Operator::$op $({ $($arg),* })? => check!(@$proposal $visit $($($arg)*)?),)*
                _ => refused("operator", offset),
            }
        };
        (@mvp $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@sign_extension $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@saturating_float_to_int $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@bulk_memory $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@reference_types $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@simd $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@threads $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@tail_call $($rest:tt)*) => { check!(admitted $($rest)*) };
        (@exceptions $($rest:tt)*) => { check!(admitted $($rest)*) };
        (admitted $visit:ident $($arg:ident)*) => {
            Ok(visitor.$visit($($arg.clone()),*)?)
        };
        (@$proposal:ident $visit:ident $($arg:ident)*) => {{
            $(let _ = $arg;)*
            refused(stringify!($proposal), offset)
        }};
    }
    wasmparser::for_each_operator!(check)
}

#[cfg(not(feature = "every-proposal"))]
#[cold]
fn refused(proposal: &str, offset: u64) -> Result<(), ScanError> {
    Err(ScanError {
        message: alloc::format!("{proposal} support is not enabled"),
        offset,
    })
}

/// Validates a whole module, in the order `wasmparser` does: its structure, then its bodies.
#[cfg(not(feature = "every-proposal"))]
pub fn module(bytes: &[u8], features: WasmFeatures) -> Result<(), ScanError> {
    use alloc::vec::Vec;
    use wasmparser::{FuncValidatorAllocations, Parser, ValidPayload, Validator};

    let mut parser = Parser::new(0);
    parser.set_features(features);
    let mut validator = Validator::new_with_features(features);
    let mut bodies = Vec::new();
    for payload in parser.parse_all(bytes) {
        if let ValidPayload::Func(function, body) = validator.payload(&payload?)? {
            bodies.push((function, body));
        }
    }
    let mut allocations = FuncValidatorAllocations::default();
    for (function, body) in bodies {
        let mut validator = function.into_validator(allocations);
        body_operators(&mut validator, &body, features)?;
        allocations = validator.into_allocations();
    }
    Ok(())
}

#[cfg(not(feature = "every-proposal"))]
fn body_operators(
    validator: &mut FuncValidator<ValidatorResources>,
    body: &wasmparser::FunctionBody<'_>,
    features: WasmFeatures,
) -> Result<(), ScanError> {
    let mut reader = body.get_binary_reader();
    validator.read_locals(&mut reader)?;
    reader.set_features(features);
    let mut operators = wasmparser::OperatorsReader::new(reader);
    while !operators.eof() {
        let (op, offset) = operators.read_with_offset()?;
        operator(validator, offset, &op)?;
    }
    Ok(operators.finish()?)
}
