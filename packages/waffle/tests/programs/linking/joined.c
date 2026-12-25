/* A program and two libraries: what each sees of the others. The libraries register themselves before `main`. */
#include "core.h"
#include "joined.h"
#include <errno.h>
#include <stdio.h>
#include <string.h>

int core_count = 10;
int core_double(int number) { return number * 2; }
int (*core_double_address(void))(int) { return core_double; }

static int constructed;
__attribute__((constructor)) static void construct(void) { constructed = plugin_count; }

static const struct plugin *plugin_called(const char *name) {
  for (int i = 0; i < plugin_count; i++)
    if (strcmp(plugins[i]->name, name) == 0) return plugins[i];
  printf("%s is missing\n", name);
  exit(1);
}

int main(void) {
  printf("plugins: %d, there before the program's own constructor: %d\n", plugin_count, constructed);
  int numbers[] = {1, 2, 3, 4};
  /* Their constructors may run in any order, as they need nothing of each other. */
  static const char *const names[] = {"first", "second"};
  for (int i = 0; i < 2; i++) printf("%s: %d\n", names[i], plugin_called(names[i])->sum(numbers, 4));

  printf("core_count: %d\n", core_count);
  first_add(5);
  printf("after first_add: %d\n", core_count);

  errno = 0;
  int answer = first_fails();
  printf("a call that fails in a library: %d, errno %s\n", answer, errno == EBADF ? "EBADF" : "wrong");

  printf("a function has one address: %s\n", first_double_address() == core_double ? "yes" : "no");
  printf("the library's own function has one too: %s\n",
         first_own_address() == first_table(2) ? "yes" : "no");
  printf("called through it: %d %d %d\n", first_table(0)(21), first_table(1)(21), first_table(2)(21));

  for (int i = 0; i < 3; i++) printf("text %d: %s\n", i, first_text(i));
  printf("zeros: %d, aligned: %s\n", first_zeros(), first_is_aligned() ? "yes" : "no");

  int sorted[] = {3, 1, 2};
  qsort(sorted, 3, sizeof(int), second_compare());
  printf("sorted by a library's function: %d %d %d\n", sorted[0], sorted[1], sorted[2]);

  char *made = second_make(3 << 20);
  size_t length = strlen(made);
  made[length - 1] = '!';
  printf("%zu bytes from a library, the last ones: %s\n", length, made + length - 3);
  free(made);
  printf("through the program's output: ");
  second_prints();
  printf("wide and small numbers: %lld %.2f %d\n", second_mixed(1LL << 40, 0.25, 'a'), second_half(5), second_many(1));
  return 0;
}
