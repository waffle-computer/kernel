//! Which functions a function can call, as far as the module shows it.
//!
//! A call through a table counts as a call to every function of the call's type that a table can
//! hold: every function that an element segment or a `ref.func` names, and every exported one when
//! the host can reach a table, since it can put those in. Types match by structure, as the engine
//! compares them.

use super::InterruptError;
use crate::abi;
use alloc::collections::BTreeMap;
use alloc::vec::Vec;
use wasmparser::{
    CompositeInnerType, ConstExpr, ElementItems, ElementKind, ExternalKind, FunctionBody, Operator,
    Parser, Payload, RecGroup, TableInit, TypeRef, ValType,
};

/// The calls of one module. A node is a defined function, by its place among them, or stands for
/// all functions of one type that a table can hold; those come after the functions.
pub(super) struct Calls {
    pub imported: u32,
    pub functions: u32,
    /// Where each node's callees start, and where the last one's end.
    starts: Vec<u32>,
    callees: Vec<u32>,
}

impl Calls {
    /// With `finished`, the module is one that the pass has added the fork transform's tables to.
    /// Calls through those only reach copies of functions, which all have a check.
    pub fn read(bytes: &[u8], finished: bool) -> Result<Calls, InterruptError> {
        let mut scan = Scan {
            finished,
            ..Scan::default()
        };
        for payload in Parser::new(0).parse_all(bytes) {
            scan.payload(payload?)?;
        }
        Ok(scan.finish())
    }

    pub fn nodes(&self) -> u32 {
        self.starts.len() as u32 - 1
    }

    pub fn is_function(&self, node: u32) -> bool {
        node < self.functions
    }

    /// The nodes that `node` calls, once for each call.
    pub fn of(&self, node: u32) -> &[u32] {
        let start = self.starts[node as usize] as usize;
        let end = self.starts[node as usize + 1] as usize;
        &self.callees[start..end]
    }
}

#[derive(Default)]
struct Scan {
    /// The number of each type: the same one for types that are equal.
    types: Vec<u32>,
    numbers: BTreeMap<(Vec<ValType>, usize), u32>,
    /// The type number of each function.
    function_types: Vec<u32>,
    imported: u32,
    /// Functions that something other than a call or an export names.
    named: Vec<u32>,
    exported: Vec<u32>,
    /// Whether the host can reach a table of the program.
    open: bool,
    finished: bool,
    /// The tables of the fork transform.
    own_tables: Vec<u32>,
    starts: Vec<u32>,
    callees: Vec<u32>,
}

impl Scan {
    fn payload(&mut self, payload: Payload<'_>) -> Result<(), InterruptError> {
        match payload {
            Payload::TypeSection(reader) => {
                for group in reader {
                    self.group(group?);
                }
            }
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    self.import(import?.ty);
                }
            }
            Payload::FunctionSection(reader) => {
                for ty in reader {
                    self.function(ty?);
                }
            }
            Payload::TableSection(reader) => {
                for table in reader {
                    if let TableInit::Expr(expression) = table?.init {
                        self.expression(&expression)?;
                    }
                }
            }
            Payload::GlobalSection(reader) => {
                for global in reader {
                    self.expression(&global?.init_expr)?;
                }
            }
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export?;
                    self.export(export.name, export.kind, export.index);
                }
            }
            Payload::ElementSection(reader) => {
                for element in reader {
                    let element = element?;
                    self.element(element.kind, element.items)?;
                }
            }
            Payload::CodeSectionEntry(body) => self.body(&body)?,
            _ => {}
        }
        Ok(())
    }

    fn group(&mut self, group: RecGroup) {
        for ty in group.into_types() {
            // The pass refuses every other kind of type.
            let CompositeInnerType::Func(function) = &ty.composite_type.inner else {
                continue;
            };
            let mut values = function.params().to_vec();
            values.extend_from_slice(function.results());
            let next = self.numbers.len() as u32;
            let key = (values, function.params().len());
            self.types.push(*self.numbers.entry(key).or_insert(next));
        }
    }

    fn import(&mut self, ty: TypeRef) {
        match ty {
            TypeRef::Func(ty) | TypeRef::FuncExact(ty) => {
                self.function(ty);
                self.imported += 1;
            }
            TypeRef::Table(_) => self.open = true,
            _ => {}
        }
    }

    fn function(&mut self, ty: u32) {
        self.function_types.push(self.types[ty as usize]);
    }

    fn export(&mut self, name: &str, kind: ExternalKind, index: u32) {
        match kind {
            ExternalKind::Func | ExternalKind::FuncExact => self.exported.push(index),
            ExternalKind::Table => self.export_table(name, index),
            _ => {}
        }
    }

    /// The pass exports the program's own tables only for the copies of its functions.
    fn export_table(&mut self, name: &str, index: u32) {
        if self.finished && [abi::COPIES_TABLE_EXPORT, abi::FUNCS_TABLE_EXPORT].contains(&name) {
            self.own_tables.push(index);
            return;
        }
        self.open |= !(self.finished && name.starts_with(abi::GUEST_TABLE_EXPORT_PREFIX));
    }

    fn element(
        &mut self,
        kind: ElementKind<'_>,
        items: ElementItems<'_>,
    ) -> Result<(), InterruptError> {
        if let ElementKind::Active { table_index, .. } = kind
            && self.own_tables.contains(&table_index.unwrap_or(0))
        {
            return Ok(());
        }
        match items {
            ElementItems::Functions(functions) => {
                for function in functions {
                    self.named.push(function?);
                }
            }
            ElementItems::Expressions(_, expressions) => {
                for expression in expressions {
                    self.expression(&expression?)?;
                }
            }
        }
        Ok(())
    }

    fn expression(&mut self, expression: &ConstExpr<'_>) -> Result<(), InterruptError> {
        for operator in expression.get_operators_reader() {
            if let Operator::RefFunc { function_index } = operator? {
                self.named.push(function_index);
            }
        }
        Ok(())
    }

    fn body(&mut self, body: &FunctionBody<'_>) -> Result<(), InterruptError> {
        self.starts.push(self.callees.len() as u32);
        let functions = self.function_types.len() as u32 - self.imported;
        for operator in body.get_operators_reader()? {
            match operator? {
                Operator::Call { function_index } | Operator::ReturnCall { function_index } => {
                    if let Some(callee) = function_index.checked_sub(self.imported) {
                        self.callees.push(callee);
                    }
                }
                Operator::CallIndirect {
                    type_index,
                    table_index,
                }
                | Operator::ReturnCallIndirect {
                    type_index,
                    table_index,
                } if !self.own_tables.contains(&table_index) => {
                    self.callees
                        .push(functions + self.types[type_index as usize]);
                }
                Operator::RefFunc { function_index } => self.named.push(function_index),
                _ => {}
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Calls {
        if self.open {
            self.named.append(&mut self.exported);
        }
        self.named.sort_unstable();
        self.named.dedup();
        let mut members: Vec<Vec<u32>> = Vec::new();
        members.resize_with(self.numbers.len(), Vec::new);
        for function in self.named {
            if let Some(callee) = function.checked_sub(self.imported) {
                members[self.function_types[function as usize] as usize].push(callee);
            }
        }
        for functions in members {
            self.starts.push(self.callees.len() as u32);
            self.callees.extend(functions);
        }
        self.starts.push(self.callees.len() as u32);
        Calls {
            imported: self.imported,
            functions: self.function_types.len() as u32 - self.imported,
            starts: self.starts,
            callees: self.callees,
        }
    }
}
