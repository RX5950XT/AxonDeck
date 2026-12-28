#!/usr/bin/env bash
# 用官方 llama.cpp b11913＋本 repo 附的 unlimited-ocr2.patch 編譯 Linux／macOS 疊加包（libllama、libmtmd），
# 對應 Windows 的 llama-b11913-unlimited-ocr2-win-x64.zip：解壓蓋在官方同一版的包上（CPU／Vulkan／CUDA／Metal 都通用，ggml 沒動）。
# 發行用的四個包由 .github/workflows/build-ocr-engine.yml 編好並用真模型驗過。
# 用法：build-unlimited-ocr2.sh [輸出.tar.gz]
set -euo pipefail
BUILD="${LLAMA_BUILD:-b11913}"
COMMIT="${LLAMA_COMMIT:-7aca0d2}"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
PATCH="$ROOT/scripts/patches/unlimited-ocr2.patch"
ARCH="$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')"
case "$(uname -s)" in
  # 旗標照官方 release.yml：同一套 rpath 與最低系統版本，才蓋得上去
  Darwin) OS=macos; EXT=dylib; JOBS="$(sysctl -n hw.ncpu)"
    FLAGS=(-DCMAKE_INSTALL_RPATH=@loader_path -DCMAKE_OSX_DEPLOYMENT_TARGET=13.3 -DGGML_METAL=OFF) ;;
  *) OS=linux; EXT=so; JOBS="$(nproc)"
    FLAGS=('-DCMAKE_INSTALL_RPATH=$ORIGIN' -DGGML_BACKEND_DL=ON) ;;
esac
OUT="${1:-$PWD/llama-${BUILD}-unlimited-ocr2-${OS}-${ARCH}.tar.gz}"
[[ -f "$PATCH" ]] || { echo "找不到 $PATCH" >&2; exit 1; }
WORK="$(mktemp -d "${TMPDIR:-/tmp}/axd-ocr2-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

git -c core.autocrlf=false clone --quiet --depth 1 --branch "$BUILD" https://github.com/ggml-org/llama.cpp.git "$WORK/src"
[[ "$(git -C "$WORK/src" rev-parse HEAD)" == "$COMMIT"* ]] || { echo "llama.cpp $BUILD 不是預期的 $COMMIT" >&2; exit 1; }
tr -d '\r' < "$PATCH" > "$WORK/ocr2.patch"
git -C "$WORK/src" apply --check "$WORK/ocr2.patch"
git -C "$WORK/src" apply "$WORK/ocr2.patch"
cmake -S "$WORK/src" -B "$WORK/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DGGML_NATIVE=OFF \
  -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TESTS=OFF "${FLAGS[@]}"
cmake --build "$WORK/build" --parallel "${BUILD_JOBS:-$JOBS}" --target llama mtmd

# 只收實體檔；捷徑（libllama.so → .so.0 → .so.0.7.0）官方包裡本來就有。外面包一層資料夾，跟官方包一樣剝一層
STAGE="$WORK/stage/llama-$BUILD"
mkdir -p "$STAGE"
find "$WORK/build/bin" -type f \( -name "libllama.*$EXT*" -o -name "libmtmd.*$EXT*" \) -exec cp {} "$STAGE/" \;
[[ "$(ls "$STAGE" | wc -l)" -eq 2 ]] || { echo "產物不對：" >&2; ls "$STAGE" >&2; exit 1; }
if [[ "$OS" == linux ]]; then strip --strip-unneeded "$STAGE"/*
else strip -x "$STAGE"/*; codesign --force -s - "$STAGE"/*; fi
cp "$WORK/src/LICENSE" "$STAGE/"
printf 'llama.cpp %s (%s) + llama.cpp-patch/unlimited-ocr2.patch\nOverlay for the official %s-%s packages: replaces libllama and libmtmd only.\n' \
  "$BUILD" "$COMMIT" "$OS" "$ARCH" > "$STAGE/axondeck-unlimited-ocr2.txt"
tar -C "$WORK/stage" -czf "$OUT" "llama-$BUILD"
echo "wrote $OUT"
tar -tvzf "$OUT"
