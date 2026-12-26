import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {importMspdiProject} from '../dist-server/engine/mspdi.js';
import {ProjectClock} from '../dist-server/engine/professional-calendar.js';
const {project,schedule}=importMspdiProject(readFileSync(process.argv[2],'utf8'),{timeZone:'UTC',confirmedTimeZone:true});
const p=project.professionalPlan;
const clock=new ProjectClock('UTC');
assert.ok(schedule.valid);
assert.equal(p.series,undefined);
const dates=p.tasks.filter(t=>t.parentId).map(t=>{
  const row=schedule.byTask.get(t.id);
  return [t.title,clock.localText(row.start),clock.localText(row.end),t.assignments.map(a=>a.amount)];
});
console.log(JSON.stringify({materialized:dates}));
assert.deepEqual(dates,['02T09','03T11','04T09','05T09'].map((s,i)=>[
  i===1?'Inspección adicional':'Control de equipos','2026-11-'+s+':00',
  '2026-11-'+s.slice(0,3)+(Number(s.slice(3))+1)+':00',[100]]));
