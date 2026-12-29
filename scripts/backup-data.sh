#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/.."
for file in "${1:-data}"/bot_database.db "${1:-data}"/bot.db "${1:-data}"/database.sqlite; do
    if [ -f "$file" ]; then exec node --env-file-if-exists=.env scripts/archive.mjs "$file"; fi
done
echo "База данных не найдена" >&2
exit 1
