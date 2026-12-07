#!/bin/bash
# Runs the sandbox tests inside a Sysbox system container, as uid 1000.
# EXPECT=inherited: the fresh /proc must be refused, and the suite must pass with the host's /proc.
# EXPECT=informative: reports how far Bubblewrap gets, and runs the suite once it can bind / at all.
# /src is the checkout, /opt/node a Node install, /out collects the job summary, and /bwrap a source tarball to build, if any.
set -euo pipefail

summary=/out/summary.md
note() { printf '%s\n' "$*" | tee -a "$summary"; }

apt-get update -qq
packages=(ca-certificates git libatomic1 python3)
if [ -f /bwrap/bubblewrap.tar.xz ]; then
  packages+=(gcc libcap-dev meson ninja-build pkg-config xz-utils)
else
  packages+=(bubblewrap)
fi
apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
if [ -f /bwrap/bubblewrap.tar.xz ]; then
  mkdir /tmp/bwrap-build
  tar -xJf /bwrap/bubblewrap.tar.xz -C /tmp/bwrap-build --strip-components=1
  (cd /tmp/bwrap-build && meson setup -q build --prefix=/usr/local -Dman=disabled -Dtests=false >/dev/null && ninja -C build install >/dev/null)
fi

useradd -m -u 1000 tester
as_tester() { runuser -u tester -- env HOME=/home/tester PATH=/usr/local/bin:/opt/node/bin:/usr/bin:/bin "$@"; }
probe() {
  local out
  if out=$(as_tester bwrap "$@" true 2>&1); then echo ok; else echo "$out"; fi
}

note "### Sysbox ${RUNTIME_VERSION}, $(as_tester bwrap --version)"
note "- kernel: $(uname -r)"
note "- root mount: $(awk '$5 == "/" {print $6, $9}' /proc/self/mountinfo)"
root_bind=$(probe --ro-bind / / --dev /dev)
fresh_proc=$(probe --ro-bind / / --dev /dev --unshare-pid --proc /proc)
note "- \`--ro-bind / /\`: ${root_bind}"
note "- \`--ro-bind / / --unshare-pid --proc /proc\`: ${fresh_proc}"

cp -a /src /home/tester/repo
chown -R tester: /home/tester/repo
cd /home/tester/repo
suite() { as_tester SANDBOX_TESTS=required "$@" node_modules/.bin/vitest run extensions/sandbox; }

case "$EXPECT" in
  inherited)
    if [ "$root_bind" != ok ] || [[ "$fresh_proc" != *"Can't mount proc on /newroot/proc"* ]]; then
      note "The container no longer fails the way this job reproduces, so its result would mean nothing."
      exit 1
    fi
    suite SANDBOX_PROC=inherited
    ;;
  informative)
    if [[ "$root_bind" == *"Unable to remount destination with correct flags"* ]]; then
      note "Bubblewrap still cannot remount / read-only here, the known failure. The suite did not run."
      exit 0
    fi
    if [ "$root_bind" != ok ]; then
      note "Bubblewrap fails here in a new way."
      exit 1
    fi
    if suite; then
      note "**The suite passes here. Consider making this job blocking.**"
    else
      note "Bubblewrap binds / here, and the suite fails."
      exit 1
    fi
    ;;
esac
