#!/bin/sh
set -eu

project=$(CDPATH= cd "$(dirname "$0")" && pwd)
if ! command -v node >/dev/null 2>&1; then
    printf '%s\n' 'Install Node.js 20 or later to run Timegrapher.' >&2
    exit 1
fi

exec node "$project/server.mjs" --open
