import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {importMspdiProject} from '../dist-server/engine/mspdi.js';
import {ProjectClock} from '../dist-server/engine/professional-calendar.js';
const {project,schedule}=importMspdiProject(readFileSync(process.argv[2],'utf8'),{timeZone:'UTC',confirmedTimeZone:true});
const clock=new ProjectClock('UTC');
console.log(JSON.stringify({direction:project.professionalPlan.backward??'forward',valid:schedule.valid,
  dates:project.professionalPlan.tasks.map(t=>{
    const row=schedule.byTask.get(t.id);
    return [t.title,t.constraint.kind,row&&clock.localText(row.start),row&&clock.localText(row.end)];
  })}));

assert.ok(schedule.valid);
const plan=project.professionalPlan;
assert.equal(plan.backward?.finishBy,clock.parseLocal('2026-11-05T17:00'));
assert.deepEqual(plan.dependencies.map(d=>[d.type,d.lag]),[['FS',30]]);
assert.deepEqual(plan.tasks.map(t=>{
  const row=schedule.byTask.get(t.id);
  return [t.title,t.constraint.kind,clock.localText(row.start),clock.localText(row.end)];
}),[['Fabricar','ALAP','2026-11-05T11:30','2026-11-05T14:30'],['Revisar','ALAP','2026-11-05T15:00','2026-11-05T17:00']]);
