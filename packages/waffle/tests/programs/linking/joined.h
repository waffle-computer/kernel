#include <stddef.h>
typedef int number_function(int);

extern int core_count;
int core_double(int number);

/* The program calls these through pointers that the libraries give it, because its file names no library. */
struct first {
  void (*add)(int);
  int (*fails)(void);
  number_function *(*double_address)(void);
  number_function *(*own_address)(void);
  number_function *(*table)(int);
  const char *(*text)(int);
  int (*zeros)(void);
  int (*is_aligned)(void);
};
struct second {
  int (*(*compare)(void))(const void *, const void *);
  char *(*make)(size_t);
  void (*prints)(void);
  long long (*mixed)(long long, double, char);
  double (*half)(int);
  int (*many)(int);
};
void joined_first(const struct first *);
void joined_second(const struct second *);

#ifndef IS_LIBRARY
static struct first of_first;
static struct second of_second;
void joined_first(const struct first *functions) { of_first = *functions; }
void joined_second(const struct second *functions) { of_second = *functions; }
#define first_add of_first.add
#define first_fails of_first.fails
#define first_double_address of_first.double_address
#define first_own_address of_first.own_address
#define first_table of_first.table
#define first_text of_first.text
#define first_zeros of_first.zeros
#define first_is_aligned of_first.is_aligned
#define second_compare of_second.compare
#define second_make of_second.make
#define second_prints of_second.prints
#define second_mixed of_second.mixed
#define second_half of_second.half
#define second_many of_second.many
#endif
