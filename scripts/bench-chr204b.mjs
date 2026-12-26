import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createMinuteProject} from '../dist-server/engine/professional-conversion.js';
import {scheduleProfessional} from '../dist-server/engine/professional-scheduler.js';
import {validateProfessionalPlan} from '../dist-server/engine/professional-validation.js';
import {expandRule,previewSeries} from '../dist-server/engine/professional-recurrence.js';
import {ChronosDatabase} from '../dist-server/server/db.js';

export function seriesSample(n){
  const project=createMinuteProject('Recurrente '+n,'2026-01-05T08:00','Europe/Madrid');
  const p=project.professionalPlan;
  const rule={start:'2026-01-05T09:00',frequency:'daily',interval:1,weekdays:[],ordinal:null,day:5,
    count:n,until:null,exclude:[],add:[],fold:'earlier',policy:'next'};
  const template={title:'Serie '+n,duration:15,basis:'working',calendarId:null,owner:'',assignments:[]};
  const t=performance.now();
  assert.equal(expandRule(rule,p.timeZone,p.start).dates.length,n);
  const a=performance.now();
  const proposal=previewSeries(p,{scope:'create',rule,template,reset:false});
  assert.deepEqual(proposal.errors,[]);
  project.professionalPlan=proposal.plan;
  return {project,expand:a-t,preview:performance.now()-a};
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){
  assert.ok(process.env.CHRONOS_TEST_SANDBOX && process.env.CHRONOS_DB_PATH && global.gc);
  const db=new ChronosDatabase(process.env.CHRONOS_DB_PATH);
  try{
    for(const n of [12,1000,3000]){
      global.gc();
      const {project,expand,preview}=seriesSample(n);
      const p=project.professionalPlan;
      const t=performance.now();
      assert.ok(!('error' in validateProfessionalPlan(p)));
      const a=performance.now();
      assert.equal(scheduleProfessional(p).valid,true);
      const b=performance.now();
      const record=db.insertProject(project);
      const c=performance.now();
      assert.deepEqual(db.getProject(record.id).professionalPlan,p);
      console.log(JSON.stringify({n,expand,preview,validate:a-t,schedule:b-a,sqlite:c-b,rssMiB:process.memoryUsage().rss/1048576}));
    }
  }finally{db.close();}
}
