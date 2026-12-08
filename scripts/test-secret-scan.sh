#!/usr/bin/env bash
# Self-test for .gitleaks.toml: proves the scanner detects credentials, that
# inline gitleaks:allow comments cannot bypass it, and that a credential removed
# from the tree is still found in history. Run by the security workflow.
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
config="$repo_root/.gitleaks.toml"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/cell-secret-scan.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/ignore"
touch "$scratch/ignore/.gitleaksignore"

scan_dir() {
  scan_exit=0
  (cd "$scratch/fixture" && gitleaks dir . --config="$config" --redact=100 \
    --ignore-gitleaks-allow --gitleaks-ignore-path="$scratch/ignore/.gitleaksignore" \
    --no-banner --report-format=json --report-path="$scratch/report.json") \
    > "$scratch/scanner.log" 2>&1 || scan_exit=$?
}

expect_detected() {
  local rule="$2"
  if [ "$scan_exit" -ne 1 ] || [ ! -f "$scratch/report.json" ] || \
    ! grep -Fq "\"RuleID\": \"$rule\"" "$scratch/report.json"; then
    echo "FAIL: $1 must be detected by $rule" >&2
    cat "$scratch/scanner.log" >&2
    exit 1
  fi
  echo "PASS: $1"
}

fixture_file() {
  rm -rf "$scratch/fixture"
  mkdir -p "$scratch/fixture/$(dirname "$1")"
  fixture="$scratch/fixture/$1"
}

# Inert positive controls, assembled so this script does not resemble a leak.
github=$(printf '%s%s' 'ghp_' '5z7Kp3Ld9Qx2Vm8Ns6Bc4Rf0Tj1Ha9Yu8We2')
node_bearer=$(printf '%s%s' 'll_agt_' '5z7Kp3Ld9Qx2Vm8Ns6Bc4Rf0Tj1Ha9Yu8We2')

fixture_file credentials.txt
printf 'token = "%s"\n' "$github" > "$fixture"
scan_dir
expect_detected 'GitHub token in a file' github-pat

fixture_file packages/executor/test/fixture.ts
printf 'const bearer = "%s";\n' "$node_bearer" > "$fixture"
scan_dir
expect_detected 'llamactl node bearer in a test fixture' llamactl-agent-token

fixture_file credentials.txt
printf 'token = "%s" # gitleaks:allow\n' "$github" > "$fixture"
scan_dir
expect_detected 'inline comments cannot bypass the scan' github-pat

fixture_file credentials.txt
printf 'token = "%s"\n' "$github" > "$fixture"
git -C "$scratch/fixture" init -q
git -C "$scratch/fixture" add credentials.txt
git -C "$scratch/fixture" -c user.name='Secret scan fixture' \
  -c user.email=fixture@example.invalid -c commit.gpgsign=false \
  -c core.hooksPath=/dev/null commit -qm 'Add fixture'
git -C "$scratch/fixture" rm -q credentials.txt
git -C "$scratch/fixture" -c user.name='Secret scan fixture' \
  -c user.email=fixture@example.invalid -c commit.gpgsign=false \
  -c core.hooksPath=/dev/null commit -qm 'Remove fixture'
scan_exit=0
gitleaks git "$scratch/fixture" --log-opts=--all --config="$config" --redact=100 \
  --ignore-gitleaks-allow --gitleaks-ignore-path="$scratch/ignore/.gitleaksignore" \
  --no-banner --report-format=json --report-path="$scratch/report.json" \
  > "$scratch/scanner.log" 2>&1 || scan_exit=$?
expect_detected 'credential removed from the tree but retained in history' github-pat
