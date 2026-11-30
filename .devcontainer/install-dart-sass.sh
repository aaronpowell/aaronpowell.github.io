#!/usr/bin/env bash
set -euo pipefail

DART_SASS_VERSION="${DART_SASS_VERSION:-1.108.2}"

case "$(uname -m)" in
    x86_64) arch="x64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

tmp="$(mktemp -d)"
curl -sfL -o "${tmp}/dart-sass.tar.gz" "https://github.com/sass/dart-sass/releases/download/${DART_SASS_VERSION}/dart-sass-${DART_SASS_VERSION}-linux-${arch}.tar.gz"
mkdir -p "${HOME}/.local"
rm -rf "${HOME}/.local/dart-sass"
tar -C "${HOME}/.local" -xf "${tmp}/dart-sass.tar.gz"
rm -rf "${tmp}"

sudo ln -sf "${HOME}/.local/dart-sass/sass" /usr/local/bin/sass
sass --version
