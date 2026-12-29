import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {parseEnv} from 'node:util';
process.umask(0o077);
const {ARMY_STATE_DIR:base}=parseEnv(fs.readFileSync('.env','utf8'));
const log=path.join(base,'weekly.json');
const report={at:new Date().toISOString(),id:randomUUID(),checks:{}};
function check(name,cmd,args,ok=[0]){
  const res=spawnSync(cmd,args,{encoding:'utf8',timeout:120000,maxBuffer:5000000});
  report.checks[name]=ok.includes(res.status);
  return report.checks[name]?res.stdout:null;
}
check('lock',process.execPath,['scripts/check-lock.mjs']);
check('tests','npm',['run','check']);
const inventory=check('inventory','npm',['sbom','--sbom-format=cyclonedx']);
if(inventory) fs.writeFileSync(path.join(base,'sbom.json'),inventory);
const updates=check('versions','npm',['outdated','--json','--fetch-retries=1','--registry=https://registry.npmjs.org/'],[0,1]);
if(updates) {
  const versions=JSON.parse(updates);
  report.updates=Object.entries(versions).map(([name,{current,latest}])=>({name,current,latest}));
}
fs.writeFileSync(log+'.tmp',JSON.stringify(report,null,2),{mode:0o600});
fs.renameSync(log+'.tmp',log);
if(Object.values(report.checks).includes(false))process.exitCode=1;
