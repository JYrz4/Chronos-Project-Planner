import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createMinuteProject} from '../dist-server/engine/professional-conversion.js';
import {emptyMinuteTask} from '../dist-server/engine/professional-types.js';
import {scheduleProfessional} from '../dist-server/engine/professional-scheduler.js';
import {validateProfessionalPlan} from '../dist-server/engine/professional-validation.js';
import {ChronosDatabase} from '../dist-server/server/db.js';

export function sample(n,dense) {
  const project=createMinuteProject('Inversa '+n+(dense?' densa':' cadena'),'2026-01-05T08:00','Europe/Madrid');
  const p=project.professionalPlan;
  p.engine='working-minutes/v2';
  p.backward={finishBy:p.start+1440*1500,useStart:true};
  for(let offset=10;offset<=60;offset+=10){
    const c=structuredClone(p.calendars[0]);
    c.id='cal'+offset;
    for(const day of c.week) for(const shift of day){shift.start+=offset;shift.end+=offset;}
    p.calendars.push(c);
  }
  for(let i=0;i<n;i++){
    const t=emptyMinuteTask('t'+i,'Actividad '+i,60);
    t.constraint.kind='ALAP';
    t.calendarId=p.calendars[i%7].id;
    p.tasks.push(t);
    for(let k=1;k<=Math.min(i,dense?5:1);k++){
      p.dependencies.push({id:'e'+i+'-'+k,predecessorId:'t'+(i-k),successorId:t.id,
        lag:5*k-15,basis:k%2?'working':'elapsed',type:['','FS','SS','FF','SF','FS'][k]});
    }
  }
  return project;
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){
  assert.ok(process.env.CHRONOS_TEST_SANDBOX && process.env.CHRONOS_DB_PATH && global.gc);
  const db=new ChronosDatabase(process.env.CHRONOS_DB_PATH);
  try{
    for(const n of [1000,5000]) for(const dense of [false,true]){
      const project=sample(n,dense), p=project.professionalPlan;
      const runs=[];
      for(let i=0;i<6;i++){
        global.gc();
        const heap=process.memoryUsage().heapUsed, phases={};
        const start=performance.now();
        assert.ok('plan' in validateProfessionalPlan(p));
        let prev=performance.now();
        phases.validation=prev-start;
        const t=prev;
        const result=scheduleProfessional(p,{onPhase(key){
          const now=performance.now();
          phases[key]=now-prev;
          prev=now;
        }});
        phases.total=performance.now()-t;
        phases.heapMiB=(process.memoryUsage().heapUsed-heap)/1048576;
        phases.rssMiB=process.memoryUsage().rss/1048576;
        assert.ok(result.valid,JSON.stringify(result.conflicts.slice(0,2)));
        assert.equal(result.byTask.size,n);
        assert.ok(result.start>=p.start&&result.finish<=p.backward.finishBy);
        if(i) runs.push(phases);
      }
      const t=performance.now();
      const saved=db.insertProject(project);
      const sqlite=performance.now()-t;
      assert.deepEqual(db.getProject(saved.id).professionalPlan,p);
      const median=Object.fromEntries(Object.keys(runs[0]).map(k=>[k,+runs.map(r=>r[k]).sort((a,b)=>a-b)[2].toFixed(2)]));
      console.log(JSON.stringify({n,edges:p.dependencies.length,median,sqlite:+sqlite.toFixed(2)}));
    }
  }finally{db.close();}
}
