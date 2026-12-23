//! Validation of modules and single operators.
//!
//! Builds that prepare programs let `wasmparser` check every proposal it knows, and name the
//! proposal in its error. They also check each module this crate writes.
//!
//! The build that only synthesizes companions reads programs this crate already admitted. It
//! checks each operator with the same `wasmparser` rules, but links only the rules of the
//! proposals in [`FEATURES`](crate::interrupt::FEATURES) and refuses the others. It leaves the
//! check of the companion to the browser that compiles it.

#[cfg(not(feature = "full-checks"))]
pub use admitted::{module, operator, operators, written};
#[cfg(feature = "full-checks")]
pub use every::{module, operator, operators, written};

/// Picks the first tokens for the operators of a proposal in
/// [`FEATURES`](crate::interrupt::FEATURES), and the second for any other. Used on the groups of
/// `wasmparser::for_each_operator!`.
macro_rules! if_admitted {
    (mvp, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (sign_extension, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (saturating_float_to_int, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (bulk_memory, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (reference_types, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (simd, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (threads, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (tail_call, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    (exceptions, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($admitted)*
    };
    ($proposal:ident, {$($admitted:tt)*}, {$($other:tt)*}) => {
        $($other)*
    };
}
pub(crate) use if_admitted;

#[cfg(any(test, feature = "full-checks"))]
mod every {
    use crate::interrupt::FEATURES;
    use crate::module::ScanError;
    use wasmparser::{FuncValidator, Operator, OperatorsReader, Validator, ValidatorResources};

    /// Validates the next operator of a body.
    pub fn operator(
        validator: &mut FuncValidator<ValidatorResources>,
        offset: u64,
        op: &Operator<'_>,
    ) -> Result<(), ScanError> {
        Ok(validator.op(offset, op)?)
    }

    /// Validates the rest of a body.
    pub fn operators(
        validator: &mut FuncValidator<ValidatorResources>,
        reader: &mut OperatorsReader<'_>,
    ) -> Result<(), ScanError> {
        while !reader.eof() {
            let (op, offset) = reader.read_with_offset()?;
            operator(validator, offset, &op)?;
        }
        Ok(reader.finish()?)
    }

    /// Validates a whole module against the admitted proposals.
    pub fn module(bytes: &[u8]) -> Result<(), ScanError> {
        Validator::new_with_features(FEATURES).validate_all(bytes)?;
        Ok(())
    }

    /// Validates a module this crate wrote.
    pub fn written(bytes: &[u8]) -> Result<(), ScanError> {
        module(bytes)
    }
}

#[cfg(any(test, not(feature = "full-checks")))]
mod admitted {
    use crate::interrupt::FEATURES;
    use crate::module::ScanError;
    use alloc::format;
    use alloc::vec::Vec;
    use wasmparser::{
        BinaryReaderError, FuncValidator, FuncValidatorAllocations, Operator, OperatorsReader,
        Parser, ValidPayload, Validator, ValidatorResources, VisitOperator, VisitSimdOperator,
    };

    /// Validates the next operator of a body.
    pub fn operator(
        validator: &mut FuncValidator<ValidatorResources>,
        offset: u64,
        op: &Operator<'_>,
    ) -> Result<(), ScanError> {
        Admitted(validator.simd_visitor(offset))
            .visit_operator(op)
            .map_err(|refusal| refusal.at(offset))
    }

    /// Why an operator was refused.
    enum Refusal {
        Rule(BinaryReaderError),
        Proposal(&'static str),
    }

    impl Refusal {
        #[cold]
        fn at(self, offset: u64) -> ScanError {
            match self {
                Refusal::Rule(error) => error.into(),
                Refusal::Proposal(proposal) => ScanError {
                    message: format!("{proposal} support is not enabled"),
                    offset,
                },
            }
        }
    }

    /// Passes the operators of the admitted proposals to `wasmparser`'s rules as they are read,
    /// and refuses the others. The rules stay out of line, so that operators already read and
    /// operators being read share them.
    struct Admitted<V>(V);

    macro_rules! visit {
        ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
            $(if_admitted!(
                $proposal,
                {
                    #[inline(never)]
                    fn $visit(&mut self $($(, $arg: $argty)*)?) -> Self::Output {
                        self.0.$visit($($($arg),*)?).map_err(Refusal::Rule)
                    }
                },
                {
                    fn $visit(&mut self $($(, _: $argty)*)?) -> Self::Output {
                        Err(Refusal::Proposal(stringify!($proposal)))
                    }
                }
            );)*
        };
    }

    impl<'a, V> VisitOperator<'a> for Admitted<V>
    where
        V: VisitSimdOperator<'a, Output = Result<(), BinaryReaderError>>,
    {
        type Output = Result<(), Refusal>;

        fn simd_visitor(
            &mut self,
        ) -> Option<&mut dyn VisitSimdOperator<'a, Output = Self::Output>> {
            Some(self)
        }

        /// The library's own version links every proposal and the operators' debug names.
        #[allow(
            unused_variables,
            reason = "a refused operator's immediates are not read"
        )]
        fn visit_operator(&mut self, op: &Operator<'a>) -> Self::Output {
            macro_rules! dispatch {
                ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                    match op {
                        $(Operator::$op $({ $($arg),* })? => if_admitted!(
                            $proposal,
                            { self.$visit($($($arg.clone()),*)?) },
                            { Err(Refusal::Proposal(stringify!($proposal))) }
                        ),)*
                        _ => Err(Refusal::Proposal("operator")),
                    }
                };
            }
            wasmparser::for_each_operator!(dispatch)
        }

        wasmparser::for_each_visit_operator!(visit);
    }

    impl<'a, V> VisitSimdOperator<'a> for Admitted<V>
    where
        V: VisitSimdOperator<'a, Output = Result<(), BinaryReaderError>>,
    {
        wasmparser::for_each_visit_simd_operator!(visit);
    }

    /// Validates the rest of a body.
    pub fn operators(
        validator: &mut FuncValidator<ValidatorResources>,
        reader: &mut OperatorsReader<'_>,
    ) -> Result<(), ScanError> {
        while !reader.eof() {
            let offset = reader.original_position();
            reader
                .visit_operator(&mut Admitted(validator.simd_visitor(offset)))?
                .map_err(|refusal| refusal.at(offset))?;
        }
        Ok(reader.finish()?)
    }

    /// Accepts a module this crate wrote. The browser checks a companion when it compiles it, and
    /// CI compares this build's companions with those of a build that checks them.
    #[cfg(not(feature = "full-checks"))]
    pub fn written(_: &[u8]) -> Result<(), ScanError> {
        Ok(())
    }

    /// Validates a whole module against the admitted proposals, in the order `wasmparser` does:
    /// its structure, then its bodies.
    pub fn module(bytes: &[u8]) -> Result<(), ScanError> {
        module_with(bytes, operators)
    }

    /// Validates a whole module, and the operators of each body with `rest`.
    pub(super) fn module_with(
        bytes: &[u8],
        rest: impl Fn(
            &mut FuncValidator<ValidatorResources>,
            &mut OperatorsReader<'_>,
        ) -> Result<(), ScanError>,
    ) -> Result<(), ScanError> {
        let mut parser = Parser::new(0);
        parser.set_features(FEATURES);
        let mut validator = Validator::new_with_features(FEATURES);
        let mut bodies = Vec::new();
        for payload in parser.parse_all(bytes) {
            if let ValidPayload::Func(function, body) = validator.payload(&payload?)? {
                bodies.push((function, body));
            }
        }
        let mut allocations = FuncValidatorAllocations::default();
        for (function, body) in bodies {
            let mut validator = function.into_validator(allocations);
            let mut reader = body.get_binary_reader();
            validator.read_locals(&mut reader)?;
            reader.set_features(FEATURES);
            rest(&mut validator, &mut OperatorsReader::new(reader))?;
            allocations = validator.into_allocations();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{admitted, every};
    use crate::generated;
    use crate::interrupt::FEATURES;
    use crate::module::ScanError;
    use alloc::vec::Vec;
    use wasmparser::{FuncValidator, OperatorsReader, ValidatorResources, WasmFeatures};

    #[test]
    fn the_admitted_proposals_are_the_feature_set() {
        macro_rules! proposals {
            ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                [$((stringify!($proposal), if_admitted!($proposal, { true }, { false }))),*]
            };
        }
        for (proposal, admitted) in wasmparser::for_each_operator!(proposals) {
            let feature = WasmFeatures::from_name(&proposal.to_uppercase());
            let expected = feature.map_or(proposal == "mvp", |feature| FEATURES.contains(feature));
            assert_eq!(admitted, expected, "{proposal}");
        }
    }

    fn one_by_one(
        validator: &mut FuncValidator<ValidatorResources>,
        reader: &mut OperatorsReader<'_>,
    ) -> Result<(), ScanError> {
        while !reader.eof() {
            let (op, offset) = reader.read_with_offset()?;
            admitted::operator(validator, offset, &op)?;
        }
        Ok(reader.finish()?)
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
                let want = every::module(&bytes).map_err(|error| error.offset);
                let got = admitted::module(&bytes).map_err(|error| error.offset);
                assert_eq!(got, want);
                let single = admitted::module_with(&bytes, one_by_one);
                assert_eq!(single.map_err(|error| error.offset), want);
                outcomes[usize::from(want.is_ok())] += 1;
            }
        }
        assert!(outcomes.iter().all(|&count| count > 100), "{outcomes:?}");
    }
}
