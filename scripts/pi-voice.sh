#!/bin/sh
# Install only when voice notes are wanted. No changes to system packages or agent configuration.
set -eu
umask 077
for name in cmake git ffmpeg curl sha256sum c++; do command -v "$name" >/dev/null || { echo "Missing $name"; exit 1; }; done
dir=${EMIN_HOME:-$HOME/.emin}/voice
mkdir -p "$dir"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone --depth 1 --branch v1.8.3 https://github.com/ggml-org/whisper.cpp.git "$tmp/src"
test "$(git -C "$tmp/src" rev-parse HEAD)" = 2eeeba56e9edd762b4b38467bab96c2517163158
cmake -S "$tmp/src" -B "$tmp/build" -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF
cmake --build "$tmp/build" --target whisper-cli -j2
curl -fsSL 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin' -o "$tmp/tiny"
echo "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21  $tmp/tiny" | sha256sum -c -
install -m700 "$tmp/build/bin/whisper-cli" "$dir/whisper-cli"
install -m600 "$tmp/tiny" "$dir/ggml-tiny.bin"
echo 'Set "voice" to true in config.json and restart emin-whatsapp.service.'
