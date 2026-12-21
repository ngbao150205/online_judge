#!/usr/bin/env bash
set -euo pipefail

SOCKET="${CONTAINERD_SOCKET:-/run/containerd/containerd.sock}"
NAMESPACE="${CONTAINERD_NAMESPACE:-kltn-build}"
IMAGE_REF="${CONTAINERD_TEST_IMAGE:-docker.io/library/alpine:3.20}"
TEST_ID="kltn-p3-smoke-$(date +%s)"

echo "=== 1. Check OS & cgroup v2 ==="
if [[ "$(uname -s)" != "Linux" ]]; then
  echo "ERROR: script nay can chay tren Linux (Ubuntu UTM)." >&2
  exit 1
fi
CGROUP_FS="$(stat -fc %T /sys/fs/cgroup)"
echo "cgroup fs: ${CGROUP_FS}"
if [[ "${CGROUP_FS}" != "cgroup2fs" ]]; then
  echo "WARN: khong phai cgroup2fs, hay kiem tra cau hinh cgroup tren host." >&2
fi

echo "=== 2. Check containerd socket ==="
if [[ ! -S "${SOCKET}" ]]; then
  echo "ERROR: khong tim thay socket ${SOCKET}" >&2
  exit 1
fi
command -v ctr >/dev/null 2>&1 || { echo "ERROR: thieu lenh ctr" >&2; exit 1; }
echo "socket OK: ${SOCKET}"

cleanup() {
  echo "=== Cleanup ==="
  ctr -a "${SOCKET}" -n "${NAMESPACE}" containers rm "${TEST_ID}" >/dev/null 2>&1 || true
  ctr -a "${SOCKET}" -n "${NAMESPACE}" snapshots rm "${TEST_ID}-snap" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "=== 3. Pull smoke-test image ==="
ctr -a "${SOCKET}" -n "${NAMESPACE}" images pull "${IMAGE_REF}" >/dev/null

echo "=== 4. Run isolated container (read-only rootfs, no network) ==="
OUT="$(ctr -a "${SOCKET}" -n "${NAMESPACE}" run --rm --read-only --net-host=false \
  "${IMAGE_REF}" "${TEST_ID}" /bin/sh -c 'echo P3_OK')"
echo "container output: ${OUT}"
[[ "${OUT}" == "P3_OK" ]] || { echo "ERROR: output khong khop" >&2; exit 1; }

echo "=== 5. Verify no leftover containers ==="
LEFTOVER="$(ctr -a "${SOCKET}" -n "${NAMESPACE}" containers ls -q | grep -Fx "${TEST_ID}" || true)"
if [[ -n "${LEFTOVER}" ]]; then
  echo "ERROR: con container ton du: ${LEFTOVER}" >&2
  exit 1
fi

echo "=== PASS: containerd P3 smoke check thanh cong ==="
