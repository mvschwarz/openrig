// A project.yaml may declare its id at the top level: Core reads `id`, then `metadata.id`, so Work does too. Invented records.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {metadataId,projectDirOf} from '../server/places/work.mjs';

const dirs=[];test.afterEach(()=>{for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const PROJECT='openrig.project/v0alpha1',head=`schema: ${PROJECT}\nkind: project\n`;

test('a top-level id finds the project folder, as metadata.id does',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'top-level-id-'));dirs.push(root);
  const dir=path.join(root,'projects','garden');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'project.yaml'),`${head}id: garden\nmissions:\n  root: missions\n`);
  assert.equal(await projectDirOf({work:root},'garden'),dir);
});

test('an empty or null top-level id falls back to metadata.id, as Core does',()=>{
  for(const id of ['','null','Null','NULL','~','null # not yet'])
    assert.equal(metadataId(`${head}id: ${id}\nmetadata:\n  id: garden\n`,PROJECT),'garden',JSON.stringify(id));
  assert.equal(metadataId(`${head}id: "null"\nmetadata:\n  id: garden\n`,PROJECT),'null','a quoted "null" is a name');
});

test('the id is read the way Core reads it',()=>{
  assert.equal(metadataId(`${head}id: "garden" # the plot\n`,PROJECT),'garden');
  assert.equal(metadataId(`${head}id: garden\nmetadata:\n  name: Garden\n`,PROJECT),'garden');
  assert.equal(metadataId(`${head}id: garden\nmetadata:\n  id: shed\n`,PROJECT),'garden','Core takes the top-level id first');
  assert.equal(metadataId(`${head}id: garden\nid: shed\n`,PROJECT),null,'two ids are no identity');
  assert.equal(metadataId(`${head}scope:\n  id: nested\n`,PROJECT),null,'only the top level');
  assert.equal(metadataId('schema: openrig.mission/v0alpha1\nid: m1\n','openrig.mission/v0alpha1'),null,'other records keep metadata.id');
});

test('an id written with a YAML tag, anchor or escape is read as the value Core reads',()=>{
  for(const id of ['!!str garden','&identity garden','"gar\\u0064en"','&identity !!str "garden"'])
    assert.equal(metadataId(`${head}id: ${id}\nmetadata:\n  id: garden\n`,PROJECT),'garden',id);
});

test('YAML hex escapes decode, and a tagged or anchored null is still null, as Core reads them',async()=>{
  const read=(id)=>metadataId(`${head}id: ${id}\nmetadata:\n  id: garden\n`,PROJECT);
  for(const id of ['"\\x67arden"','"\\U00000067arden"','&identity null','&identity ~','&identity','!!null null'])
    assert.equal(read(id),'garden',id);
  assert.equal(read('!!str null'),'null','a tagged string is a name');
  assert.equal(read('"\\UFFFFFFFF"'),null,'no such character');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'top-level-id-'));dirs.push(root);
  for(const [folder,id,metadata] of [['one','"\\x73hed"','shed'],['two','&identity null','plot']]){
    const dir=path.join(root,'projects',folder);fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'project.yaml'),`${head}id: ${id}\nmetadata:\n  id: ${metadata}\n`);
    assert.equal(await projectDirOf({work:root},metadata),dir,id);
  }
});

test('a quoted top-level id key owns the mission and its work, as Core reads it',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'top-level-id-'));dirs.push(root);
  const dir=path.join(root,'projects','plot');fs.mkdirSync(dir,{recursive:true});
  for(const key of ['"id"',"'id'",'id ']){
    assert.equal(metadataId(`${head}${key}: garden\nmetadata:\n  id: shed\n`,PROJECT),'garden',key);
  }
  assert.equal(metadataId(`${head}id: garden\n"id": shed\n`,PROJECT),null,'two ids are no identity');
  fs.writeFileSync(path.join(dir,'project.yaml'),`${head}"id": garden\nmetadata:\n  id: shed\n`);
  assert.equal(await projectDirOf({work:root},'garden'),dir);
  assert.equal(await projectDirOf({work:root},'shed'),null);
});
