import fs from 'node:fs';
const lock=JSON.parse(fs.readFileSync('package-lock.json','utf8'));
if(lock.lockfileVersion!==3) throw Error('Unsupported lockfile');
for(const [id,pkg] of Object.entries(lock.packages)){
  if(id && (!pkg.resolved?.startsWith('https://registry.npmjs.org/') || !/^sha512-/.test(pkg.integrity||'')))
    throw Error('Check registry or integrity for '+id);
}
console.log('Verified registry and integrity metadata:',Object.keys(lock.packages).length-1);
