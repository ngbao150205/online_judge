#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
case "${1:-}" in
  lint) exec docker run --rm -v "$ROOT:/workspace" -w /workspace/proto bufbuild/buf:1.73.0 lint ;;
  generate) exec docker run --rm -v "$ROOT:/workspace" -w /workspace/proto bufbuild/buf:1.73.0 generate --template buf.gen.yaml ;;
  *) echo "Usage: $0 lint|generate" >&2; exit 2 ;;
esac
