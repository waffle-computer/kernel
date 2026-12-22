//! Validation of modules and single operators.
//!
//! Builds that prepare programs let `wasmparser` check every proposal it knows, and name the
//! proposal in its error. The build that only synthesizes companions reads programs this crate
//! already admitted. It checks each operator with the same `wasmparser` rules, but links only the
//! rules of the proposals in [`FEATURES`](crate::interrupt::FEATURES) and refuses the others.

#[cfg(not(feature = "every-proposal"))]
pub use admitted::{module, operator};
#[cfg(feature = "every-proposal")]
pub use every::{module, operator};

/// Picks the first expression for the operators of a proposal in
/// [`FEATURES`](crate::interrupt::FEATURES), and the second for any other. Used on the groups of
/// `wasmparser::for_each_operator!`.
macro_rules! if_admitted {
    (mvp, $admitted:expr, $other:expr) => {
        $admitted
    };
    (sign_extension, $admitted:expr, $other:expr) => {
        $admitted
    };
    (saturating_float_to_int, $admitted:expr, $other:expr) => {
        $admitted
    };
    (bulk_memory, $admitted:expr, $other:expr) => {
        $admitted
    };
    (reference_types, $admitted:expr, $other:expr) => {
        $admitted
    };
    (simd, $admitted:expr, $other:expr) => {
        $admitted
    };
    (threads, $admitted:expr, $other:expr) => {
        $admitted
    };
    (tail_call, $admitted:expr, $other:expr) => {
        $admitted
    };
    (exceptions, $admitted:expr, $other:expr) => {
        $admitted
    };
    ($proposal:ident, $admitted:expr, $other:expr) => {
        $other
    };
}
pub(crate) use if_admitted;

#[cfg(feature = "every-proposal")]
mod every {
    use crate::module::ScanError;
    use wasmparser::{FuncValidator, Operator, Validator, ValidatorResources, WasmFeatures};

    /// Validates the next operator of a body.
    pub fn operator(
        validator: &mut FuncValidator<ValidatorResources>,
        offset: u64,
        op: &Operator<'_>,
    ) -> Result<(), ScanError> {
        Ok(validator.op(offset, op)?)
    }

    /// Validates a whole module.
    pub fn module(bytes: &[u8], features: WasmFeatures) -> Result<(), ScanError> {
        Validator::new_with_features(features).validate_all(bytes)?;
        Ok(())
    }
}

#[cfg(any(test, not(feature = "every-proposal")))]
mod admitted {
    use super::if_admitted;
    use crate::module::ScanError;
    use alloc::format;
    use alloc::vec::Vec;
    use wasmparser::{
        FuncValidator, FuncValidatorAllocations, FunctionBody, Operator, OperatorsReader, Parser,
        ValidPayload, Validator, ValidatorResources, VisitOperator, VisitSimdOperator,
        WasmFeatures,
    };

    /// Validates the next operator of a body.
    #[allow(
        unused_variables,
        reason = "a refused operator's immediates are not read"
    )]
    pub fn operator(
        validator: &mut FuncValidator<ValidatorResources>,
        offset: u64,
        op: &Operator<'_>,
    ) -> Result<(), ScanError> {
        let mut visitor = validator.simd_visitor(offset);
        macro_rules! check {
            ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                match op {
                    $(Operator::$op $({ $($arg),* })? => if_admitted!(
                        $proposal,
                        Ok(visitor.$visit($($($arg.clone()),*)?)?),
                        refused(stringify!($proposal), offset)
                    ),)*
                    _ => refused("operator", offset),
                }
            };
        }
        wasmparser::for_each_operator!(check)
    }

    #[cold]
    fn refused(proposal: &str, offset: u64) -> Result<(), ScanError> {
        Err(ScanError {
            message: format!("{proposal} support is not enabled"),
            offset,
        })
    }

    /// Validates a whole module, in the order `wasmparser` does: its structure, then its bodies.
    pub fn module(bytes: &[u8], features: WasmFeatures) -> Result<(), ScanError> {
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
            operators(&mut validator, &body, features)?;
            allocations = validator.into_allocations();
        }
        Ok(())
    }

    fn operators(
        validator: &mut FuncValidator<ValidatorResources>,
        body: &FunctionBody<'_>,
        features: WasmFeatures,
    ) -> Result<(), ScanError> {
        let mut reader = body.get_binary_reader();
        validator.read_locals(&mut reader)?;
        reader.set_features(features);
        let mut operators = OperatorsReader::new(reader);
        while !operators.eof() {
            let (op, offset) = operators.read_with_offset()?;
            operator(validator, offset, &op)?;
        }
        Ok(operators.finish()?)
    }
}

#[cfg(test)]
mod tests {
    use super::{admitted, every};
    use crate::generated;
    use crate::interrupt::FEATURES;
    use alloc::vec::Vec;
    use wasmparser::WasmFeatures;

    #[test]
    fn the_admitted_proposals_are_the_feature_set() {
        macro_rules! proposals {
            ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                [$((stringify!($proposal), if_admitted!($proposal, true, false))),*]
            };
        }
        for (proposal, admitted) in wasmparser::for_each_operator!(proposals) {
            let feature = WasmFeatures::from_name(&proposal.to_uppercase());
            let expected = feature.map_or(proposal == "mvp", |feature| FEATURES.contains(feature));
            assert_eq!(admitted, expected, "{proposal}");
        }
    }

    /// Whole modules and modules with one changed byte are valid under both checks or neither.
    /// Only operators of other proposals change the message, never where the check stops.
    #[test]
    fn both_checks_agree() {
        let (modules, mut random) = generated::modules(400);
        let mut outcomes = [0usize; 2];
        for module in &modules {
            for changed in [false, true, true, true] {
                let mut bytes: Vec<u8> = module.clone();
                if changed {
                    let at = random.next() % bytes.len();
                    bytes[at] = random.next() as u8;
                }
                let want = every::module(&bytes, FEATURES).map_err(|error| error.offset);
                let got = admitted::module(&bytes, FEATURES).map_err(|error| error.offset);
                assert_eq!(got, want);
                outcomes[usize::from(want.is_ok())] += 1;
            }
        }
        assert!(outcomes.iter().all(|&count| count > 100), "{outcomes:?}");
    }
}
