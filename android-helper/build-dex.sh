#!/usr/bin/env sh
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

script_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
[ -n "$sdk" ] && [ -d "$sdk/platforms" ] || fail "Set ANDROID_HOME or ANDROID_SDK_ROOT to an Android SDK with platforms."
data_dir=${PALMO_DATA_DIR:-}
data_dir=${data_dir#"${data_dir%%[![:space:]]*}"}
data_dir=${data_dir%"${data_dir##*[![:space:]]}"}
out=${data_dir:-"$HOME/.local/share/palmo"}/bin
min_api=30

javac=javac
if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
    javac=$JAVA_HOME/bin/javac
fi
version=$("$javac" -version 2>&1) || fail "Cannot run javac -version. Install JDK 17+."
major=$(printf '%s\n' "$version" | sed -n 's/^javac \([0-9][0-9]*\).*/\1/p')
[ -n "$major" ] && [ "$major" -ge 17 ] || fail "JDK 17+ required (found $version)."

api=0
for jar in "$sdk"/platforms/android-*/android.jar; do
    [ -f "$jar" ] || continue
    level=${jar%/android.jar}
    level=${level##*/android-}
    case "$level" in ''|*[!0-9]*) continue ;; esac
    if [ "$level" -ge "$min_api" ] && [ "$level" -gt "$api" ]; then
        api=$level
        android_jar=$jar
    fi
done
[ "$api" -ge "$min_api" ] || fail "Install Android SDK platform android-$min_api or newer."

# BSD sort lacks GNU sort -V. Sort numeric components and prefer stable releases on ties.
tools=$(
    for tool in "$sdk"/build-tools/*/d8; do
        [ -f "$tool" ] && [ -x "$tool" ] || continue
        dir=${tool%/d8}
        name=${dir##*/}
        # POSIX.1-2008 allows leading '(' here. Bash 3.2 needs balanced patterns
        # inside command substitution or it treats the first ')' as its end.
        case "$name" in (*-*) stable=0 ;; (*) stable=1 ;; esac
        printf '%s %s %s\n' "${name%%-*}" "$stable" "$name"
    done | awk '{split($1,v,"."); print v[1]+0, v[2]+0, v[3]+0, $2, $3}' |
        LC_ALL=C sort -k1,1n -k2,2n -k3,3n -k4,4n | tail -n 1
)
[ -n "$tools" ] || fail "Install Android SDK Build-Tools with d8."
d8=$sdk/build-tools/${tools##* }/d8

work=$(mktemp -d "${TMPDIR:-/tmp}/palmo-build.XXXXXXXX")
dex_tmp=
sha_tmp=
cleanup() {
    if [ -n "$dex_tmp" ]; then rm -f "$dex_tmp"; fi
    if [ -n "$sha_tmp" ]; then rm -f "$sha_tmp"; fi
    rm -rf "$work"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
mkdir -p "$work/classes" "$work/dex" "$out"
"$javac" --release 11 -Xlint:deprecation -encoding UTF-8 -cp "$android_jar" \
    -d "$work/classes" "$script_dir/src/dev/palmo/UiDaemon.java"
set -- "$work"/classes/dev/palmo/*.class
[ -f "$1" ] || fail "javac did not produce class files."
"$d8" --min-api "$min_api" --lib "$android_jar" --output "$work/dex" "$@"
[ -s "$work/dex/classes.dex" ] || fail "d8 did not produce classes.dex."

target=$out/palmo-ui-daemon.dex
# mktemp on macOS requires trailing Xs. Use a unique basename for both sibling files.
id=${work##*/}
dex_tmp=$target.$id.tmp
sha_tmp=$target.sha256.$id.tmp
(set -C; cat "$work/dex/classes.dex" > "$dex_tmp")
if command -v sha256sum >/dev/null 2>&1; then
    checksum=$(sha256sum < "$dex_tmp")
elif command -v shasum >/dev/null 2>&1; then
    checksum=$(shasum -a 256 < "$dex_tmp")
else
    fail "Install sha256sum or shasum."
fi
hash=${checksum%% *}
[ "${#hash}" -eq 64 ] || fail "Invalid SHA-256 output."
(set -C; printf '%s  palmo-ui-daemon.dex\n' "$hash" > "$sha_tmp")
mv -f "$dex_tmp" "$target"
mv -f "$sha_tmp" "$target.sha256"
printf 'Built %s (SHA-256 %s)\n' "$target" "$hash"
