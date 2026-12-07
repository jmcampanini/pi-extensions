#!/bin/bash
# Runs the sandbox tests as uid 1000 inside a Sysbox 0.6 system container, where the kernel refuses a fresh /proc.
# /src is the checkout, /opt/node a Node install, and /out collects the job summary.
set -euo pipefail

summary=/out/summary.md
note() { printf '%s\n' "$*" | tee -a "$summary"; }

apt-get update -qq
apt-get install -y -qq --no-install-recommends bubblewrap ca-certificates git libatomic1 python3 >/dev/null

useradd -m -u 1000 tester
as_tester() { runuser -u tester -- env HOME=/home/tester PATH=/opt/node/bin:/usr/bin:/bin "$@"; }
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
if [ "$root_bind" != ok ] || [[ "$fresh_proc" != *"Can't mount proc on /newroot/proc"* ]]; then
  note "The container no longer fails the way this job reproduces, so its result would mean nothing."
  exit 1
fi

cp -a /src /home/tester/repo
chown -R tester: /home/tester/repo
cd /home/tester/repo
as_tester SANDBOX_TESTS=required SANDBOX_PROC=inherited node_modules/.bin/vitest run extensions/sandbox
