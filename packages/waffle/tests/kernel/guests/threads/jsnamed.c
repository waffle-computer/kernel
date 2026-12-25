// `jsguest` with one more import, which has the names of something that every object of JavaScript inherits.
#include "jsguest.c"

__attribute__((import_module("constructor"), import_name("getOwnPropertyDescriptor"))) extern int inherited(void);
OFFER(js_inherited) int js_inherited(void) { return inherited(); }
