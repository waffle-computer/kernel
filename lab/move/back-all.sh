#!/bin/bash
# All that `back.sh` can show, one after another: Chromium, then Firefox and WebKit, and at last
# what happens without two parts of the repair, which has to fail. Usage: back-all.sh OUT_DIR
cd "$(dirname "$0")/../.." || exit 1
out=$1
status=0
bash lab/move/back.sh "$out/repaired" chromium || status=1
bash lab/move/back.sh "$out/repaired" firefox webkit || status=1
echo "repaired: $status"
# Each of the two changes the files, so they come last and in this order.
LAB_UNREPAIRED=programs bash lab/move/back.sh "$out/without-programs-rule" chromium && status=1
LAB_UNREPAIRED=late bash lab/move/back.sh "$out/without-late-files" chromium && status=1
exit $status
