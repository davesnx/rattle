#!/bin/bash
# Copyright 2026 Anthropic PBC
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

runner="$1"
file="$TEST_TMPDIR/module.wasm"
out="$TEST_TMPDIR/out"
err="$TEST_TMPDIR/err"
export XDG_CACHE_HOME="$TEST_TMPDIR/cache"

invoke() {
    PATH=/nonexistent "$runner" run "$@" >"$out" 2>"$err"
}

reject() {
    local reason="$1"
    shift
    if invoke "$@"; then
        exit 1
    fi
    test ! -s "$out"
    grep -F -- "$reason" "$err" > /dev/null
}

expect() {
    local result="$1"
    shift
    invoke --invoke "$@"
    test ! -s "$err"
    printf '%s\n' "$result" | cmp - "$out"
}

printf '\0asm\x01\0\0\0\x01\x08\x02\x60\0\0\x60\0\x01\x7f\x03\x03\x02\0\x01\x07\x0e\x02\x06_start\0\0\x01x\0\x01\x0a\x0a\x02\x03\0\0\x0b\x04\0\x41\x2a\x0b' >"$file"
cp "$file" "$file.original"
reject 'usage:' "$file"
reject 'usage:' --invoke x
reject 'missing export' --invoke unknown "$file"
reject 'wrong number' --invoke x "$file" 1
reject 'unreachable in function 0 at byte 0x2c' --invoke _start "$file"
expect 42 x "$file"
cmp "$file" "$file.original"

export XDG_CACHE_HOME="$TEST_TMPDIR/arithmetic"
printf '\0asm\x01\0\0\0\x01\x07\x01\x60\x02\x7f\x7f\x01\x7f\x03\x02\x01\0\x07\x07\x01\x03add\0\0\x0a\x09\x01\x07\0\x20\0\x20\x01\x6a\x0b' >"$file"
reject 'wrong number' --invoke add "$file" 1
reject 'invalid i32' --invoke add "$file" 2147483648 0
reject 'invalid i32' --invoke add "$file" -2147483649 0
invoke --interpret --invoke add "$file" 3 4
printf '7\n' | cmp - "$out"
test ! -e "$XDG_CACHE_HOME/rattle_wasm"
expect -2147483648 add "$file" 2147483647 1
images=("$XDG_CACHE_HOME"/rattle_wasm/*)
test "${#images[@]}" = 1
test -x "${images[0]}"
ln "${images[0]}" "$TEST_TMPDIR/first"
expect -1 add "$file" -1 0
test "${images[0]}" -ef "$TEST_TMPDIR/first"
reject 'invalid budget' --budget -1 --invoke add "$file" 9 3
reject 'work budget exhausted' --budget 5 --invoke add "$file" 9 3
invoke --budget 6 --invoke add "$file" 9 3
printf '12\n' | cmp - "$out"
printf '\x06\0\0\0\0\0\0\0\x09\0\0\0\0\0\0\0\x03\0\0\0\0\0\0\0' | "${images[0]}" >"$out"
printf '\x0c\0\0\0' | cmp - "$out"
chmod u+w "${images[0]}"
printf '\0' | dd of="${images[0]}" conv=notrunc status=none
chmod 500 "${images[0]}"
expect 12 add "$file" 9 3
test ! "${images[0]}" -ef "$TEST_TMPDIR/first"
XDG_CACHE_HOME="$file" expect 12 add "$file" 9 3
mkdir -p "$TEST_TMPDIR/shared/rattle_wasm"
chmod 755 "$TEST_TMPDIR/shared/rattle_wasm"
XDG_CACHE_HOME="$TEST_TMPDIR/shared" expect 12 add "$file" 9 3
test -z "$(ls -A "$TEST_TMPDIR/shared/rattle_wasm")"
printf '\x6b\x0b' | dd of="$file" bs=1 seek=$(($(stat -c %s "$file") - 2)) conv=notrunc status=none
expect 6 add "$file" 9 3

export XDG_CACHE_HOME="$TEST_TMPDIR/multiple"
printf '\0asm\x01\0\0\0\x01\x0a\x02\x60\0\x01\x7f\x60\0\x02\x7f\x7e\x03\x03\x02\0\x01\x07\x05\x01\x01x\0\0\x0a\x11\x02\x06\0\x10\x01\xa7\x6a\x0b\x08\0\x41\x28\x42\x02\x0c\0\x0b' >"$file"
expect 42 x "$file"
images=("$XDG_CACHE_HOME"/rattle_wasm/*)
printf '\x07\0\0\0\0\0\0\0' | "${images[0]}" >"$out"
printf '\x2a\0\0\0' | cmp - "$out"
reject 'work budget exhausted' --budget 6 --invoke x "$file"
export XDG_CACHE_HOME="$TEST_TMPDIR/cache"

printf '\0asm\x01\0\0\0\x01\x05\x01\x60\0\x01\x7f\x03\x02\x01\0\x07\x05\x01\x01x\0\0\x0a\x10\x01\x0e\x02\x0a\x7f\x01\x7e\x41\x2a\x21\0\x20\0\x0f\0\x0b' >"$file"
expect 42 x "$file"

printf '\0asm\x01\0\0\0\x01\x0d\x02\x60\x02\x7f\x7f\x01\x7f\x60\x02\x7f\x7f\x01\x7f\x03\x03\x02\0\x01\x07\x0d\x02\x03add\0\0\x03sub\0\x01\x0aE\x02\x21\x02\x0a\x7f\x01\x7e\x20\0\xac\x20\x01\xac\x7c\x22\x0c\xa7\xac\x20\x0cR\x04\x40\0\x0b\x20\x0c\xa7\x21\x02\x20\x02\x0f\0\x0b\x21\x02\x0a\x7f\x01\x7e\x20\0\xac\x20\x01\xac\x7d\x22\x0c\xa7\xac\x20\x0cR\x04\x40\0\x0b\x20\x0c\xa7\x21\x02\x20\x02\x0f\0\x0b' >"$file"
expect 8 add "$file" 5 3
expect 2 sub "$file" 5 3
reject 'unreachable in function 0 at byte 0x44' --invoke add "$file" 2147483647 1

printf '\0asm\x01\0\0\0\x01\x07\x01\x60\x02\x7f\x7f\x01\x7f\x03\x02\x01\0\x07\x05\x01\x01x\0\0\x0a\x09\x01\x07\0\x20\0\x20\x01\x6e\x0b' >"$file"
reject 'integer divide by zero in function 0 at byte 0x25' --invoke x "$file" 17 0
expect 3 x "$file" 17 5

printf '\0asm\x01\0\0\0\x01\x06\x01\x60\x01\x7e\x01\x7e\x03\x02\x01\0\x07\x05\x01\x01i\0\0\x0a\x06\x01\x04\0\x20\0\x0b' >"$file"
reject 'invalid i64' --invoke i "$file" 9223372036854775808
expect -9223372036854775808 i "$file" -9223372036854775808

printf '\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x07\x05\x01\x01r\0\0\x0a\x06\x01\x04\0\x10\0\x0b' >"$file"
reject 'call frame limit' --invoke r "$file"
printf '\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x07\x05\x01\x01r\0\0\x0a\x09\x01\x07\0\x03\x40\x0c\0\x0b\x0b' >"$file"
reject 'work budget exhausted' --invoke r "$file"
printf '\0asm\x01\0\0\0\x01\x05\x01\x60\x01\x7f\0\x03\x02\x01\0\x05\x03\x01\0\x10\x07\x05\x01\x01f\0\0\x0a\x0d\x01\x0b\0\x41\0\x41\0\x20\0\xfc\x0b\0\x0b' >"$file"
invoke --invoke f "$file" 999994
reject 'work budget exhausted' --invoke f "$file" 999995
printf '\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x07\x05\x01\x01v\0\0\x0a\x04\x01\x02\0\x0b' >"$file"
invoke --invoke v "$file"
test ! -s "$out"
test ! -s "$err"

for pages in 1 0; do
    printf '\0asm\x01\0\0\0\x01\x06\x01\x60\x01\x7f\x01\x7f\x03\x02\x01\0\x05\x03\x01\0%b\x07\x05\x01\x01x\0\0\x0a\x09\x01\x07\0\x20\0\x28\x02\0\x0b\x0b\x08\x01\0\x41\0\x0b\x02\x2a\0' "\\x$pages" >"$file"
    if ((pages)); then
        expect 42 x "$file" 0
        reject 'out of bounds memory access in function 0 at byte 0x27' --invoke x "$file" 65533
    else
        reject 'data segment 0 is out of bounds' --invoke x "$file" 0
    fi
done

printf '\0asm' >"$file"
reject 'malformed module' --invoke x "$file"
truncate -s 1048577 "$file"
reject 'module exceeds' --invoke x "$file"
