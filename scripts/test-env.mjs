import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.umask(0o077);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'armylyb-test-'));
for (const name of Object.keys(process.env)) {
  if (/TOKEN|SECRET|KEY|WEBHOOK|DATABASE_PATH|BACKUP_DIR|SECURITY_LOG_DIR/.test(name)) delete process.env[name];
}
Object.assign(process.env,{NODE_ENV:'test',LOG_DIR:tmp,SECURITY_LOG_DIR:tmp,DATABASE_PATH:path.join(tmp,'bot.db')});
process.on('exit',()=>fs.rmSync(tmp,{recursive:true,force:true}));
