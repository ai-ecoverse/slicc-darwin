#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out="${1:-$here/bin}"
mkdir -p "$out"
cc="${CC:-xcrun clang}"
flags="-arch arm64 -mmacosx-version-min=11.0 -Os -Wall -Wextra -Werror -Wno-unused-parameter"
$cc $flags -o "$out/slicc-darwin-agent" "$here/agent.c"
$cc $flags -dynamiclib -install_name /System/Library/Frameworks/GSS.framework/Versions/A/GSS \
  -current_version 1.0 -compatibility_version 1.0 -o "$out/GSS" "$here/gss.c"
strip -x "$out/slicc-darwin-agent" "$out/GSS"
codesign -f -s - "$out/slicc-darwin-agent" "$out/GSS"
cd "$out" && shasum -a 256 slicc-darwin-agent GSS | tee SHA256SUMS
