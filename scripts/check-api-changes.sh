#!/usr/bin/env bash
# Fails when a change would break apps that already use an API version.
# Usage: check-api-changes.sh <branch to compare with, for example origin/main>
set -euo pipefail
base=$1
image=tufin/oasdiff:v1.42.0@sha256:e40b7fc48900e9d25da18a3dfe0d81b6df2ffa15f3e118b93ee75292ce3b7f6e
before=$(mktemp -d)
trap 'rm -rf "$before"' EXIT
failed=0
for path in $(git ls-tree --name-only "$base" openapi/ 2>/dev/null); do
  file=$(basename "$path")
  git show "$base:$path" > "$before/$file"
  if [ ! -f "$path" ]; then
    echo "$file is gone. Retire a version with sunsetAt first, and remove it when nobody calls it any more"
    failed=1
    continue
  fi
  echo "Comparing $file"
  docker run --rm -v "$before:/before:ro" -v "$PWD/openapi:/after:ro" "$image" \
    breaking "/before/$file" "/after/$file" --fail-on ERR || failed=1
done
exit "$failed"
