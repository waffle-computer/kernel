/* What the program `names` and its two libraries know of each other. */
#include <time.h>

/*
 * The other files may use this function of a library by its name. WASI's compiler hides all others. The library then asks
 * for its address like for that of somebody else's, because another file could have one of this name too.
 * A plain call the linker binds itself.
 */
#define FOR_ALL __attribute__((visibility("default")))

/* The program has this one. */
int program_adds(int number);

/* The program calls these through pointers that the libraries give it, because its file names no library. */
struct first {
  void (*says)(const char *text);
  int (*reads_clocks)(struct timespec *steady, struct timespec *wall);
  int (*has_clocks)(clockid_t steady, clockid_t wall);
  int (*reads_errno)(void);
  void (*fails)(void);
  void (*sets_errno)(int);
  int (*asks_program)(int);
  int (*is_on_stack)(void);
  int (*is_aligned)(void);
  int (*is_whole)(void);
  int (*(*name)(int))(int);
  const char *(*twin)(void);
  void (*says_when_it_ends)(void);
};
struct second {
  const char *(*text)(void);
  const char *(*twin)(void);
};
void names_first(const struct first *);
void names_second(const struct second *);
