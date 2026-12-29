import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,createCipheriv,createDecipheriv,randomUUID} from 'node:crypto';
import {DatabaseSync,backup} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const check = file => {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) throw Error('SQLite integrity check failed');
    return Object.fromEntries(['users','service_forms','audit_records','department_transfers','reports']
      .map(table=>[table, db.prepare('SELECT count(*) n FROM '+table).get().n]));
  } finally {db.close()}
};
function getKey(file) {
  const stat=fs.statSync(file);
  if(!stat.isFile() || (stat.mode & 0o077) || stat.size!==32) throw Error('Expected private key file (32 bytes, 0600)');
  return fs.readFileSync(file);
}
export function restore(archive,keyfile,destination){
  const payload=fs.readFileSync(archive);
  if(payload.subarray(0,4).toString()!=='ALB1') throw Error('Invalid header');
  const decipher=createDecipheriv('aes-256-gcm',getKey(keyfile),payload.subarray(4,16));
  decipher.setAuthTag(payload.subarray(16,32));
  const plain=Buffer.concat([decipher.update(payload.subarray(32)),decipher.final()]);
  fs.writeFileSync(destination,plain,{flag:'wx',mode:0o600});
  return check(destination);
}
export async function snapshot(file,folder,keyfile){
  const key=getKey(keyfile);
  fs.mkdirSync(folder,{mode:0o700,recursive:true});
  const staging=fs.mkdtempSync(path.join(folder,'.snapshot-'));
  const name='armylyb-'+Date.now()+'-'+randomUUID()+'.enc';
  try {
    const temp=path.join(staging,'snapshot.db');
    const source=new DatabaseSync(file,{readOnly:true});
    try { await backup(source,temp) } finally {source.close()}
    const counts=check(temp);
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,iv);
    const encrypted=Buffer.concat([cipher.update(fs.readFileSync(temp)),cipher.final()]);
    const packed=path.join(staging,name);
    fs.writeFileSync(packed,Buffer.concat([Buffer.from('ALB1'),iv,cipher.getAuthTag(),encrypted]),{mode:0o600,flush:true});
    const recovered=restore(packed,keyfile,path.join(staging,'restore.db'));
    if(JSON.stringify(counts)!==JSON.stringify(recovered)) throw Error('Restore mismatch');
    fs.renameSync(packed,path.join(folder,name));
    for(const entry of fs.readdirSync(folder)){
      const match=/^armylyb-(\d{13})-[a-f0-9-]{36}\.enc$/.exec(entry);
      if(match && Date.now()-Number(match[1])>30*86400000) fs.unlinkSync(path.join(folder,entry));
    }
    return {name,counts};
  } finally { fs.rmSync(staging,{recursive:true,force:true}) }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  process.umask(0o077);
  const key=process.env.BACKUP_KEY_FILE;
  if(!key) throw Error('BACKUP_KEY_FILE is required');
  if(process.argv[2]==='restore') console.log(restore(process.argv[3],key,process.argv[4]));
  else console.log(await snapshot(process.argv[2]||process.env.DATABASE_PATH||'data/bot_database.db',process.env.BACKUP_DIR,key));
}
