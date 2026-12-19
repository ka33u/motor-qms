#!/bin/bash
# Run using Python 3.14 on the build host. The target arch must match the deployment machine.
set -eu
cd "$(dirname "$0")/.."
arch="${1:-$(uname -m)}"
case "$arch" in
    arm64|aarch64) arch=aarch64;;
    amd64|x86_64) arch=x86_64;;
    *) echo "请输入 arm64 或 amd64"; exit 2;;
esac
.venv/bin/python -m pip download --only-binary=:all: --platform "manylinux_2_28_$arch" \
  --platform "manylinux_2_27_$arch" --platform "manylinux_2_17_$arch" \
  --platform "manylinux2014_$arch" --platform "manylinux_2_34_$arch" \
  --dest .local/linux-wheels -r requirements.lock
