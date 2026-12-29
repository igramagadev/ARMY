import fs from 'node:fs';
import path from 'node:path';
const file=path.join(process.env.LOG_DIR||'data/logs','health.json');
try {
  const state=JSON.parse(fs.readFileSync(file,'utf8'));
  process.kill(state.pid,0);
  if(!state.ready || Date.now()-state.at>90000 || !state.lastBackup || Date.now()-state.lastBackup>7200000) process.exitCode=1;
  console.log(JSON.stringify(state));
} catch { process.exitCode=1 }
