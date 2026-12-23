//! Index remapping and re-encoding of the input's operators.

use crate::check::if_admitted;
use alloc::borrow::Cow;
use alloc::vec::Vec;
use core::cmp::Ordering;
use core::convert::Infallible;
use wasm_encoder::Instruction;
use wasm_encoder::reencode::{Error, Reencode};
use wasmparser::Operator;

/// Maps the input's function indices to the output's.
#[derive(Clone, Copy)]
pub struct Remap {
    /// The suspend import's index in the input.
    pub suspend: u32,
    /// The leaf function's index in the output.
    pub leaf: u32,
}

impl Reencode for Remap {
    type Error = Infallible;

    fn function_index(&mut self, function: u32) -> Result<u32, Error<Infallible>> {
        Ok(self.function(function))
    }
}

impl Remap {
    /// Keeps every index.
    pub fn identity() -> Remap {
        Remap {
            suspend: u32::MAX,
            leaf: u32::MAX,
        }
    }

    pub fn function(&self, function: u32) -> u32 {
        match function.cmp(&self.suspend) {
            Ordering::Less => function,
            Ordering::Equal => self.leaf,
            Ordering::Greater => function - 1,
        }
    }

    /// Re-encodes a borrowed operator, or returns `None` when it has no encoding. Operators of
    /// the admitted proposals are matched here by their immediates. `wasm-encoder`'s own
    /// [`Reencode::instruction`] takes the operator by value and links every proposal, so only
    /// builds that check every proposal use it, for the others.
    #[allow(
        unused_variables,
        reason = "an unadmitted operator's immediates are not read"
    )]
    pub fn operator<'a>(mut self, operator: &Operator<'a>) -> Option<Instruction<'a>> {
        macro_rules! encode {
            ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                Some(match operator {
                    $(Operator::$op $({ $($arg),* })? => if_admitted!(
                        $proposal,
                        { encode!($op [$($($arg)*)?] $($($arg)*)?) },
                        { return self.unadmitted(operator) }
                    ),)*
                    _ => return self.unadmitted(operator),
                })
            };
            ($op:ident []) => { Instruction::$op };
            ($op:ident [memarg] $arg:ident) => { Instruction::$op(self.mem_arg(*$arg).ok()?) };
            ($op:ident [memarg lane] $arg:ident $lane:ident) => {
                Instruction::$op { memarg: self.mem_arg(*$arg).ok()?, lane: *$lane }
            };
            ($op:ident [ordering] $arg:ident) => { Instruction::$op(self.ordering(*$arg).ok()?) };
            ($op:ident [function_index] $arg:ident) => { Instruction::$op(self.function(*$arg)) };
            ($op:ident [blockty] $arg:ident) => { Instruction::$op(self.block_type(*$arg).ok()?) };
            ($op:ident [ty] $arg:ident) => { Instruction::$op(self.val_type(*$arg).ok()?) };
            ($op:ident [tys] $arg:ident) => {
                Instruction::$op(Cow::Owned(self.val_types($arg.clone()).ok()?))
            };
            ($op:ident [hty] $arg:ident) => { Instruction::$op(self.heap_type(*$arg).ok()?) };
            ($op:ident [targets] $arg:ident) => {{
                let depths = $arg.targets().collect::<Result<Vec<u32>, _>>().ok()?;
                Instruction::$op(Cow::Owned(depths), $arg.default())
            }};
            ($op:ident [try_table] $arg:ident) => {{
                let ty = self.block_type($arg.ty).ok()?;
                let catches = $arg.catches.iter().map(|&catch| self.catch(catch));
                Instruction::$op(ty, Cow::Owned(catches.collect::<Result<Vec<_>, _>>().ok()?))
            }};
            (V128Const [value] $arg:ident) => { Instruction::V128Const($arg.i128()) };
            ($op:ident [value] $arg:ident) => { Instruction::$op((*$arg).into()) };
            // Every other index stays, as do branch depths and lanes.
            ($op:ident [$name:ident] $arg:ident) => { Instruction::$op(*$arg) };
            ($op:ident [$($name:ident)*] $($arg:ident)*) => {
                Instruction::$op { $($name: *$arg),* }
            };
        }
        wasmparser::for_each_operator!(encode)
    }

    #[cfg(feature = "full-checks")]
    fn unadmitted<'a>(mut self, operator: &Operator<'a>) -> Option<Instruction<'a>> {
        self.instruction(operator.clone()).ok()
    }

    #[cfg(not(feature = "full-checks"))]
    fn unadmitted<'a>(self, _: &Operator<'a>) -> Option<Instruction<'a>> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::Remap;
    use crate::check::if_admitted;
    use crate::generated;
    use alloc::vec::Vec;
    use wasm_encoder::reencode::Reencode;
    use wasm_encoder::{Encode, Instruction};
    use wasmparser::{FunctionBody, Operator, Parser, Payload};

    fn admitted(operator: &Operator<'_>) -> bool {
        macro_rules! proposals {
            ($(@$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                match operator {
                    $(Operator::$op { .. } => if_admitted!($proposal, { true }, { false }),)*
                    _ => false,
                }
            };
        }
        wasmparser::for_each_operator!(proposals)
    }

    fn encoded(instruction: Instruction<'_>) -> Vec<u8> {
        let mut bytes = Vec::new();
        instruction.encode(&mut bytes);
        bytes
    }

    /// Compares each operator of a body, and counts the unadmitted and the admitted ones.
    fn compare(remap: &mut Remap, body: &FunctionBody<'_>, counts: &mut [usize; 2]) {
        for operator in body.get_operators_reader().expect("operators") {
            let operator = operator.expect("operator");
            let admitted = admitted(&operator);
            counts[usize::from(admitted)] += 1;
            let ours = remap.operator(&operator).map(encoded);
            let expects_encoding = admitted || cfg!(feature = "full-checks");
            assert_eq!(ours.is_some(), expects_encoding, "{operator:?}");
            let library = remap.instruction(operator.clone()).expect("an encoding");
            if let Some(ours) = ours {
                assert_eq!(ours, encoded(library), "{operator:?}");
            }
        }
    }

    fn compare_module(remap: &mut Remap, module: &[u8], counts: &mut [usize; 2]) {
        for payload in Parser::new(0).parse_all(module) {
            if let Payload::CodeSectionEntry(body) = payload.expect("valid module") {
                compare(remap, &body, counts);
            }
        }
    }

    /// Builds that check every proposal leave the operators of the others to the library. The
    /// page's build has no encoding for them.
    #[test]
    fn encodes_what_the_library_encodes() {
        let mut remap = Remap {
            suspend: 2,
            leaf: 900,
        };
        let mut counts = [0usize; 2];
        for module in &generated::modules(400).0 {
            compare_module(&mut remap, module, &mut counts);
        }
        assert!(counts[0] > 1_000, "{counts:?}");
        assert!(counts[1] > 10_000, "{counts:?}");
    }
}
