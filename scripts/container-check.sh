#!/bin/sh
set -eu
docker run --rm --network none --read-only --tmpfs /app/data:uid=1000,gid=1000 --tmpfs /tmp --entrypoint node "${1:-armylyb-bot}" --input-type=module -e '
import {initDb} from "./dist/database/db.js";
import fs from "node:fs";
import {randomBytes} from "node:crypto";
import {snapshot} from "./scripts/archive.mjs";
import {createBot} from "./dist/bot.js";
if(process.getuid()===0) throw Error("root");
initDb();
fs.writeFileSync("/tmp/backup.key",randomBytes(32),{mode:0o600});
console.log(process.version,process.getuid(),await snapshot("/app/data/bot_database.db","/tmp/backup","/tmp/backup.key"));
await createBot().destroy();
'
