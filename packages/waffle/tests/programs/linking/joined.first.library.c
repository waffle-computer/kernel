#define IS_LIBRARY
#include "joined.h"
#include "library.h"
#include <stdint.h>
#include <unistd.h>

int first_triple(int number) { return number * 3; }
static int hidden_negate(int number) { return -number; }

/* The addresses in these are known only when the library is in memory. */
static number_function *const functions[] = {core_double, hidden_negate, first_triple};
static const char *texts[] = {"zero", "one", "two"};
static int zeros[1000];
static _Alignas(64) char aligned[3] = {1, 2, 3};

static int sum(const int *numbers, size_t count) {
  int all = 0;
  for (size_t i = 0; i < count; i++) all += numbers[i];
  library_checkpoint();
  return all;
}
static void add(int more) { core_count += more; }
static int fails(void) { return close(1000); }
static number_function *double_address(void) { return core_double; }
static number_function *own_address(void) { return first_triple; }
static number_function *table(int index) { return functions[index]; }
static const char *text(int index) { return texts[index]; }
static int count_zeros(void) {
  int others = 0;
  for (size_t i = 0; i < sizeof zeros / sizeof *zeros; i++) others += zeros[i] != 0;
  return others;
}
static int is_aligned(void) { return (uintptr_t)aligned % 64 == 0 && aligned[2] == 3; }

static const struct plugin plugin = {"first", sum, 0};
static const struct first all = {add, fails, double_address, own_address, table, text, count_zeros, is_aligned};
__attribute__((constructor)) static void construct(void) {
  plugin_register(&plugin);
  joined_first(&all);
}
