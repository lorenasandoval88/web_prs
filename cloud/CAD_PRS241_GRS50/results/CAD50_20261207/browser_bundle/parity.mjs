import fs from 'node:fs';
import {predictModel,adjustScore,ancestryFromPCs,sumScore,projectAncestry} from './runtime.mjs';
const data=JSON.parse(fs.readFileSync(0,'utf8'));
let result;
if(data.operation==='model') result=data.rows.map(r=>predictModel(data.model,r));
else if(data.operation==='adjust') result=data.rows.map(r=>adjustScore(r.raw,r.pcs,r.label,r.probabilities,data.reference));
else if(data.operation==='ancestry') result=data.rows.map(pcs=>ancestryFromPCs(pcs,data.classifier));
else if(data.operation==='score') result=data.rows.map(r=>sumScore(data.definitions,r.predictions,r.observed,r.mode));
else if(data.operation==='projection') result=await projectAncestry(new Map(data.calls),data.manifest,
  async p=>JSON.parse(fs.readFileSync(data.directory+'/'+p,'utf8')));
else throw Error('Unknown parity operation');
process.stdout.write(JSON.stringify(result));
