import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {singleInstance,releaseInstance} from '../src/utils/runtime.ts';
import {snapshot,restore} from '../scripts/archive.mjs';
import {beginOperation,operationSent,reconcileOperations,outstanding,storeServiceForm,initDb,closeDatabase,dbVersion} from '../src/database/db.ts';
import {compactImage} from '../src/features/reportVision.ts';
import {redact} from '../src/utils/devlog.ts';
import sharp from "sharp";

const folder=process.env.LOG_DIR!;
const file=process.env.DATABASE_PATH!;
assert.equal(process.env.NODE_ENV,"test");
initDb();
after(closeDatabase);
test("SQLite исключает второй экземпляр и снимает блокировку при выходе",()=>{
  singleInstance(file);
  assert.throws(()=>singleInstance(file));
  releaseInstance();
  singleInstance(file);
  releaseInstance();
});
test("Внешнее изменение БД отличается от локального",()=>{
  const before=dbVersion();
  const external=new DatabaseSync(file);
  external.exec("CREATE TABLE ops_test(id INTEGER)");
  external.close();
  assert.notEqual(dbVersion(),before);
});
test("Сверка отличает записанный билет от незавершённой операции",()=>{
  assert.equal(beginOperation("ticket:10","ticket","1","2"),true);
  operationSent("ticket:10","30");
  assert.equal(beginOperation("ticket:10","ticket","1","2"),false);
  assert.equal(reconcileOperations(),0);
  storeServiceForm({id:"10",author:"1",kind:"ticket",state:"approved",auditId:"30",created:Date.now(),roles:[],users:[],body:"test"});
  assert.equal(reconcileOperations(),1);
  assert.equal(outstanding(0).length,0);
});
test("Архив с WAL восстанавливается отдельно, чужой ключ и перезапись запрещены",async()=>{
  const key=path.join(folder,"key");
  fs.writeFileSync(key,randomBytes(32),{mode:0o600});
  const result=await snapshot(file,folder,key);
  const target=path.join(folder,"copy.db");
  const archive=path.join(folder,result.name);
  assert.deepEqual(restore(archive,key,target),result.counts);
  assert.throws(()=>restore(archive,key,target));
  fs.writeFileSync(key,randomBytes(32));
  assert.throws(()=>restore(archive,key,target+'2'));
  assert.equal(fs.existsSync(target+'2'),false);
});
test("Оригинал нечитаемого изображения не передаётся, PNG преобразуется в JPEG",async()=>{
  await assert.rejects(compactImage(Buffer.from("invalid")));
  const png=await sharp({create:{width:10,height:10,channels:3,background:"black"}}).png().toBuffer();
  const image=await compactImage(png);
  assert.equal(image.mime,"image/jpeg");
  assert.equal((await sharp(Buffer.from(image.data,"base64")).metadata()).format,"jpeg");
});
test("Логи скрывают ключи, подписанные ссылки и вебхуки",()=>{
  process.env.REPORT_VISION_KEY="fake-private-value";
  const result=redact("fake-private-value https://cdn.discordapp.com/attachments/123/abc?secret /webhooks/123/private");
  assert.doesNotMatch(result,/fake-private-value|123\/private|abc\?secret/);
});

test("Ошибка доступа разрешает повтор, неопределённый результат требует сверки",async()=>{
  const {operationFailed,operationPending,serviceForm}=await import('../src/database/db.ts');
  storeServiceForm({id:"11",author:"1",kind:"stock",state:"pending",created:Date.now(),roles:[],users:[],body:"test"});
  const start=()=>beginOperation("stock:11","stock","1","2");
  assert.ok(start());
  operationFailed("stock:11",{status:403});
  assert.ok(start());
  operationFailed("stock:11",{status:503});
  assert.equal(start(),false);
  assert.ok(operationPending("stock:11"));
  operationSent("stock:11","31");
  assert.equal(reconcileOperations(),1);
  assert.equal(serviceForm("11")?.auditId,"31");
  assert.equal(reconcileOperations(),0);
});
