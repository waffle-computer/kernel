#include "arity.h"
#include "ffi.h"
#include "wayland-private.h"
#include <assert.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

enum { PREFIX = 2, MAX_ARGS = PREFIX + WL_CLOSURE_MAX_ARGS };
_Static_assert(WL_CLOSURE_MAX_ARGS == 20, "Review dispatch on upgrade");
static unsigned called;

static uint32_t sentinel(unsigned i) { return 0x81234567u + i * 0x10001u; }

#define PARAM(i) uint32_t arg##i
#define ARG(i) arg##i
#define LISTENER(n)                                                            \
  static void listener##n(SLOTS_##n(PARAM)) {                                  \
    uint32_t seen[] = {SLOTS_##n(ARG)};                                        \
    for (unsigned i = 0; i < n; i++)                                           \
      assert(seen[i] == sentinel(i));                                          \
    called = n;                                                                \
  }
FOR_EACH_ARITY(LISTENER)
#define ENTRY(n) [n] = FFI_FN(listener##n),
static const ffi_fn listeners[] = {FOR_EACH_ARITY(ENTRY)};

static void reject_invalid(void) {
  ffi_cif cif;
  ffi_type floating = {sizeof(float)}, aggregate = {sizeof(struct { int x; })};
  ffi_type *bad[] = {&ffi_type_sint8,  &ffi_type_uint8,
                     &ffi_type_sint16, &ffi_type_uint16,
                     &ffi_type_uint64, &ffi_type_sint64,
                     &floating,        &aggregate,
                     &ffi_type_void,   NULL};
  ffi_type *args[] = {&ffi_type_pointer, &ffi_type_pointer, NULL};
  assert(ffi_prep_cif(NULL, FFI_DEFAULT_ABI, PREFIX, &ffi_type_void, args) ==
         FFI_BAD_TYPEDEF);
  assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, PREFIX, &ffi_type_void, NULL) ==
         FFI_BAD_TYPEDEF);
  assert(ffi_prep_cif(&cif, (ffi_abi)0, PREFIX, &ffi_type_void, args) ==
         FFI_BAD_ABI);
  assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, PREFIX, &ffi_type_uint32, args) ==
         FFI_BAD_TYPEDEF);
  assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, PREFIX - 1, &ffi_type_void,
                      args) == FFI_BAD_TYPEDEF);
  assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, MAX_ARGS + 1, &ffi_type_void,
                      args) == FFI_BAD_TYPEDEF);
  for (unsigned i = 0; i < sizeof(bad) / sizeof(*bad); i++) {
    args[PREFIX] = bad[i];
    assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, PREFIX + 1, &ffi_type_void,
                        args) == FFI_BAD_TYPEDEF);
  }
}

static void invalid_call(const char *mode, ffi_type **types, void **values) {
  ffi_cif cif = {0};
  if (strcmp(mode, "unprepared"))
    assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, PREFIX, &ffi_type_void, types) ==
           FFI_OK);
  if (!strcmp(mode, "mutated"))
    types[PREFIX - 1] = &ffi_type_uint64;
  if (!strcmp(mode, "null-slot"))
    values[PREFIX - 1] = NULL;
  ffi_call(&cif, !strcmp(mode, "null") ? NULL : listeners[PREFIX], NULL,
           !strcmp(mode, "null-values") ? NULL : values);
}

int main(int argc, char **argv) {
  reject_invalid();
  ffi_type *types[MAX_ARGS] = {&ffi_type_pointer, &ffi_type_pointer};
  ffi_type *payload[] = {&ffi_type_uint, &ffi_type_sint, &ffi_type_slong,
                         &ffi_type_ulong, &ffi_type_pointer};
  uint32_t words[MAX_ARGS];
  void *values[MAX_ARGS];
  for (unsigned i = 0; i < MAX_ARGS; i++) {
    if (i >= PREFIX)
      types[i] = payload[i % (sizeof(payload) / sizeof(*payload))];
    words[i] = sentinel(i);
    values[i] = &words[i];
  }
  if (argc == 2) {
    invalid_call(argv[1], types, values);
    return 1;
  }
  for (unsigned n = PREFIX; n <= MAX_ARGS; n++) {
    ffi_cif cif;
    assert(ffi_prep_cif(&cif, FFI_DEFAULT_ABI, n, &ffi_type_void, types) ==
           FFI_OK);
    ffi_call(&cif, listeners[n], NULL, values);
    assert(called == n);
  }
  return 0;
}
