// A program with the 24-byte signal record every libc before waffle-v0.4.28 reserves on the stack
// for its handler. It calls the kernel itself, so the record's size does not follow the pinned
// libc, and it checks the bytes behind each record the kernel writes.
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define PROC_IMPORT(name) __attribute__((__import_module__("runtime_proc"), __import_name__(#name)))

struct raw_siginfo {
  int32_t code;
  int32_t pid;
  int32_t status;
  uint32_t val_lo;
  uint32_t val_hi;
  int32_t overrun;
};
_Static_assert(sizeof(struct raw_siginfo) == 24, "published programs reserve 24 bytes");

PROC_IMPORT(signal) int32_t rp_signal(int32_t signal, int32_t mode);
PROC_IMPORT(signal_mask) int32_t rp_signal_mask(int32_t how, const uint64_t *set, uint64_t *old);
PROC_IMPORT(claim_signal) int32_t rp_claim_signal(struct raw_siginfo *info);
PROC_IMPORT(sigtimedwait)
int32_t rp_sigtimedwait(const uint64_t *set, int32_t *signo, struct raw_siginfo *info,
                        const void *timeout);
PROC_IMPORT(getpid) int32_t rp_getpid(void);
PROC_IMPORT(kill) int32_t rp_kill(int32_t pid, int32_t signal);
PROC_IMPORT(sigqueue) int32_t rp_sigqueue(int32_t pid, int32_t signal, int32_t value);

enum { SIGNAL_HANDLE = 2, MASK_BLOCK = 0, DISPATCH_RAN = 1 };
enum { SIGNAL_USR1 = 10, SIGNAL_USR2 = 12, QUEUED_VALUE = 41 };
#define GUARD 0x5ca1ab1eu
#define GUARD_WORDS 8

struct guarded_record {
  struct raw_siginfo raw;
  uint32_t guard[GUARD_WORDS];
};

static void arm(struct guarded_record *record) {
  memset(&record->raw, 0xa5, sizeof record->raw);
  for (int i = 0; i < GUARD_WORDS; i++) record->guard[i] = GUARD;
}

static int overwritten(const struct guarded_record *record) {
  int words = 0;
  for (int i = 0; i < GUARD_WORDS; i++) words += record->guard[i] != GUARD;
  return words;
}

static void report(const char *from, int32_t signal, const struct guarded_record *record) {
  printf("%s: signal=%d code=%d value=%u overwritten=%d\n", from, (int)signal,
         (int)record->raw.code, (unsigned)record->raw.val_lo, overwritten(record));
}

__attribute__((export_name("__waffle_signal_dispatch"))) int32_t dispatch(void) {
  struct guarded_record record;
  arm(&record);
  int32_t signal = rp_claim_signal(&record.raw);
  if (signal <= 0) return 0;
  report("handler", signal, &record);
  return DISPATCH_RAN;
}

static void take(int32_t signal) {
  struct guarded_record record;
  arm(&record);
  uint64_t set = UINT64_C(1) << (signal - 1);
  int32_t taken = 0;
  int32_t error = rp_sigtimedwait(&set, &taken, &record.raw, NULL);
  if (error != 0) printf("sigtimedwait error %d\n", (int)error);
  report("sigtimedwait", taken, &record);
}

int main(void) {
  int32_t self = rp_getpid();
  rp_signal(SIGNAL_USR1, SIGNAL_HANDLE);
  rp_kill(self, SIGNAL_USR1);
  rp_sigqueue(self, SIGNAL_USR1, QUEUED_VALUE);
  uint64_t set = UINT64_C(1) << (SIGNAL_USR2 - 1);
  rp_signal_mask(MASK_BLOCK, &set, NULL);
  rp_kill(self, SIGNAL_USR2);
  take(SIGNAL_USR2);
  rp_sigqueue(self, SIGNAL_USR2, QUEUED_VALUE);
  take(SIGNAL_USR2);
  return 0;
}
