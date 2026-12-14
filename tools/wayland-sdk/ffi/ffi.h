#ifndef WAYLAND_WASM_FFI_H
#define WAYLAND_WASM_FFI_H

/* Only the wasm32 listener ABI used by libwayland. */
typedef enum { FFI_DEFAULT_ABI = 1 } ffi_abi;
typedef enum { FFI_OK, FFI_BAD_TYPEDEF, FFI_BAD_ABI } ffi_status;
typedef struct {
  unsigned size;
} ffi_type;
extern ffi_type ffi_type_void, ffi_type_pointer;
extern ffi_type ffi_type_uint8, ffi_type_uint16, ffi_type_uint32,
    ffi_type_uint64;
extern ffi_type ffi_type_sint8, ffi_type_sint16, ffi_type_sint32,
    ffi_type_sint64;

#define ffi_type_uint ffi_type_uint32
#define ffi_type_sint ffi_type_sint32
#define ffi_type_ulong ffi_type_uint32
#define ffi_type_slong ffi_type_sint32

typedef struct {
  ffi_abi abi;
  unsigned nargs;
  ffi_type *rtype;
  ffi_type **arg_types;
} ffi_cif;

typedef void (*ffi_fn)(void);
#define FFI_FN(fn) ((ffi_fn)(fn))

ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned nargs,
                        ffi_type *rtype, ffi_type **args);
void ffi_call(ffi_cif *cif, ffi_fn fn, void *result, void **values);

#endif
