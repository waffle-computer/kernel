#include "ffi.h"
#include "arity.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

_Static_assert(sizeof(void *) == 4 && sizeof(long) == 4 && sizeof(int) == 4,
               "Wayland listener slots require wasm32");
enum { PREFIX = 2, MAX_ARGS = PREFIX + 20 };

ffi_type ffi_type_void = {0}, ffi_type_pointer = {sizeof(void *)};
ffi_type ffi_type_uint8 = {1}, ffi_type_uint16 = {2}, ffi_type_uint32 = {4},
         ffi_type_uint64 = {8};
ffi_type ffi_type_sint8 = {1}, ffi_type_sint16 = {2}, ffi_type_sint32 = {4},
         ffi_type_sint64 = {8};

static ffi_status check(const ffi_cif *cif) {
  if (cif->abi != FFI_DEFAULT_ABI)
    return FFI_BAD_ABI;
  if (cif->rtype != &ffi_type_void || !cif->arg_types || cif->nargs < PREFIX ||
      cif->nargs > MAX_ARGS)
    return FFI_BAD_TYPEDEF;
  for (unsigned i = 0; i < cif->nargs; i++) {
    ffi_type *type = cif->arg_types[i];
    if ((type != &ffi_type_pointer && type != &ffi_type_sint32 &&
         type != &ffi_type_uint32) ||
        type->size != sizeof(uint32_t))
      return FFI_BAD_TYPEDEF;
  }
  return FFI_OK;
}

ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned nargs,
                        ffi_type *rtype, ffi_type **args) {
  if (!cif)
    return FFI_BAD_TYPEDEF;
  *cif = (ffi_cif){abi, nargs, rtype, args};
  return check(cif);
}

/* Each arity needs its own Wasm function type. No variadic calls. */
#define WORD(i) uint32_t
#define VALUE(i) words[i]
#define DISPATCH(n)                                                            \
  case n:                                                                      \
    ((void (*)(SLOTS_##n(WORD)))fn)(SLOTS_##n(VALUE));                         \
    return;

void ffi_call(ffi_cif *cif, ffi_fn fn, void *result, void **values) {
  (void)result;
  if (!cif || !fn || !values || check(cif) != FFI_OK)
    abort();
  uint32_t words[MAX_ARGS];
  for (unsigned i = 0; i < cif->nargs; i++) {
    if (!values[i])
      abort();
    memcpy(&words[i], values[i], sizeof(words[i]));
  }
  switch (cif->nargs) {
    FOR_EACH_ARITY(DISPATCH)
  default:
    abort();
  }
}
