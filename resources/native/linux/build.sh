#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
INC="${XCB_SYSROOT:-$HOME/.local/xcb-sysroot}/usr/include"
OUT="${1:-$DIR/papers-x11d}"
gcc -O2 -Wall -Wextra -I"$INC" "$DIR/papers-x11d.c" -o "$OUT" \
  /usr/lib/x86_64-linux-gnu/libxcb.so.1 \
  /usr/lib/x86_64-linux-gnu/libxcb-shape.so.0
echo "Built $OUT"
