#!/bin/sh
# Approve the current interface for other people: copies it into stable/, which their app follows.
# Run from the repo root, then commit and push.
set -e
mkdir -p stable
for f in $(python3 -c "import json;print(' '.join(json.load(open('version.json'))['files']))"); do cp "$f" stable/; done
cp version.json stable/
echo "stable is now interface version $(python3 -c "import json;print(json.load(open('version.json'))['v'])")"
