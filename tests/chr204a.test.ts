import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { emptyMinuteTask, newProfessionalPlan, type MinuteTask, type ProfessionalPlan } from '../engine/professional-types.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { validateProfessionalPlan } from '../engine/professional-validation.js';
import { createPlanPatch, applyPlanPatch } from '../engine/professional-history-stack.js';
import { ProjectClock } from '../engine/professional-calendar.js';

const zero = Date.UTC(2026, 10, 2) / 60000;
function reverse(target: number, useStart = false): ProfessionalPlan {
  return { ...newProfessionalPlan('UTC', zero), engine: 'working-minutes/v2', backward: { finishBy: zero + target, useStart } };
}
function leaf(id: string, duration: number) {
  const task = emptyMinuteTask(id, id, duration);
  task.constraint.kind = 'ALAP';
  return task;
}
const pair = (p: {start:number;end:number}) => [p.start-zero,p.end-zero];

describe('CHR-204-A', () => {
  it('enumera todas las soluciones de 2400 DAG pequeños con calendarios, restricciones y ambas bases', () => {
    let seed = 204;
    function random(n: number) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 4294967296 * n);
    }
    const H = 10;
    let valid = 0;
    const covered = new Set<string>();
    for (let trial = 0; trial < 2400; trial++) {
      const plan = reverse(H, true);
      // The reference model consumes each minute separately. Outside [0,H)
      // the project is always open so signed lags have a defined result.
      const masks = Array.from({length:4},()=>Array.from({length:H},()=>random(5)>0));
      const open = (m:number, x:number) => x<0 || x>=H || masks[m][x];
      plan.calendars = masks.map((_,m) => {
        const shifts: {start:number;end:number}[] = [];
        for(let x=0;x<=H;x++) if(open(m,x)){
          if(shifts.at(-1)?.end===x) shifts.at(-1)!.end++;
          else shifts.push({start:x,end:x+1});
        }
        shifts.at(-1)!.end=1440;
        return {id:'c'+m,name:'C'+m,week:Array.from({length:7},(_,i)=>i===1?shifts:[{start:0,end:1440}]),exceptions:[]};
      });
      plan.calendarId='c0';
      plan.tasks=Array.from({length:3},(_,i)=>{
        const t=leaf('t'+i,random(4));
        t.calendarId='c'+(i+1);
        t.basis=random(5) ? 'working':'elapsed';
        if(!random(4)) t.constraint={kind:(['MSO','MFO','SNET','SNLT','FNET','FNLT'] as const)[random(6)],at:zero+random(H+1)};
        return t;
      });
      for(const [a,b] of [[0,1],[0,2],[1,2]]) if(random(5)) {
        plan.dependencies.push({id:'e'+a+b,predecessorId:'t'+a,successorId:'t'+b,
          type:(['FS','SS','FF','SF'] as const)[random(4)],basis:random(2)?'working':'elapsed',lag:random(5)-2});
      }
      function choices(t:MinuteTask,i:number){
        const result:number[][]=[];
        const at=(t.constraint.at??zero)-zero;
        for(let s=0;s<=H;s++){
          let f=s, d=t.duration;
          const ok=(x:number)=>t.basis==='elapsed'||(open(0,x)&&open(i+1,x));
          if(d&&!ok(s)) continue;
          while(d&&f<H) if(ok(f++)) d--;
          if(d) continue;
          const legal={ALAP:true,ASAP:true,MSO:s===at,MFO:f===at,SNET:s>=at,SNLT:s<=at,FNET:f>=at,FNLT:f<=at};
          if(legal[t.constraint.kind]) result.push([s,f]);
        }
        return result;
      }
      const [A,B,C]=plan.tasks.map(choices);
      const sols:number[][][]=[];
      for(const a of A) for(const b of B) for(const c of C){
        const rows=[a,b,c];
        if(plan.dependencies.every(e=>{
          let x=rows[Number(e.predecessorId[1])][Number(e.type[0]==='F')];
          const y=rows[Number(e.successorId[1])][Number(e.type[1]==='F')];
          let n=Math.abs(e.lag);
          while(n){
            if(e.lag<0) x--;
            if(e.basis==='elapsed'||open(0,x)) n--;
            if(e.lag>0) x++;
          }
          return y>=x;
        })) sols.push(rows);
      }
      const actual=scheduleProfessional(plan);
      assert.equal(actual.valid,!!sols.length,'seed 204 trial '+trial+' '+JSON.stringify(actual.conflicts));
      if(!sols.length) continue;
      valid++;
      // Removing a satisfied lower release cannot move the greatest feasible
      // placement. Also vary input order without changing any identity.
      const unbounded = scheduleProfessional({...plan, tasks:[...plan.tasks].reverse(),
        dependencies:[...plan.dependencies].reverse(), backward:{finishBy:zero+H,useStart:false}});
      assert.ok(unbounded.valid,'without release '+trial);
      for(const e of plan.dependencies) covered.add(e.type+e.lag+e.basis);
      for(let i=0;i<3;i++){
        const row=actual.byTask.get('t'+i)!;
        const starts=sols.map(sol=>sol[i][0]);
        const ends=sols.map(sol=>sol[i][1]);
        assert.deepEqual(pair(row),[Math.max(...starts),Math.max(...ends)],'latest '+trial);
        assert.deepEqual(pair(unbounded.byTask.get('t'+i)!),pair(row),'permutation '+trial);
        assert.deepEqual(pair(row.early!),[Math.min(...starts),Math.min(...ends)],'earliest '+trial);
        assert.equal(row.critical,Math.min(...starts)===Math.max(...starts));
      }
    }
    console.log({valid,invalid:2400-valid,combinations:covered.size});
    assert.equal(covered.size,40);
    assert.ok(valid>500&&valid<2300);
  });

  it('reproduce las referencias CHR-204-D y separa duración, objetivo y margen',()=>{
    for(const [type,lag,s,f] of [['FS',60,660,840],['SS',-60,900,1020],['FF',60,780,900],['SF',120,840,960]] as const){
      const p=reverse(1020);
      p.calendars.push({id:'short',name:'B',week:Array(7).fill([{start:540,end:720},{start:840,end:960}]),exceptions:[]});
      p.tasks=[leaf('a',120),{...leaf('b',60),calendarId:'short'}];
      p.dependencies=[{id:'ab',type,lag,basis:'working',predecessorId:'a',successorId:'b'}];
      const result=scheduleProfessional(p);
      assert.ok(result.valid);
      assert.deepEqual(pair(result.byTask.get('a')!),[s,f]);
      assert.deepEqual(pair(result.byTask.get('b')!),[900,960]);
      assert.equal(result.byTask.get('a')!.floatMinutes,null);
      if(type==='FS'){
        p.tasks[0].manual={start:zero+780,end:zero+900};
        assert.equal(scheduleProfessional(p).valid,false);
        p.tasks[0].manual=null;
        p.tasks[1]={...leaf('b',60),manual:{start:zero+780,end:zero+840}};
        assert.deepEqual(pair(scheduleProfessional(p).byTask.get('a')!),[540,660]);
        p.dependencies[0].basis='elapsed';
        assert.deepEqual(pair(scheduleProfessional(p).byTask.get('a')!),[600,720]);
      }
    }
  });
  it('versión, vacío, preferencias, margen negativo, redes desconectadas, resumen y ciclo',()=>{
    const p=reverse(10,true);
    assert.equal(scheduleProfessional(p).span,null);
    assert.ok('error' in validateProfessionalPlan({...p,engine:'working-minutes/v1'}));
    assert.ok('error' in validateProfessionalPlan({...p,backward:undefined}));
    p.tasks=['a','b','c'].map(id=>({...leaf(id,2),basis:'elapsed'}));
    p.dependencies=[{id:'ab',type:'FS',lag:0,basis:'elapsed',predecessorId:'a',successorId:'b'}];
    p.tasks[1].constraint.kind='ASAP';
    const mixed=scheduleProfessional(p);
    assert.deepEqual([...p.tasks.map(t=>pair(mixed.byTask.get(t.id)!))],[[0,2],[2,4],[8,10]]);
    assert.equal(mixed.byTask.get('a')!.floatMinutes,6);
    assert.equal(mixed.byTask.get('a')!.freeFloatMinutes,0);
    p.backward!.finishBy=zero+3;
    const impossible=scheduleProfessional(p);
    assert.equal(impossible.valid,false);
    assert.equal(impossible.byTask.get('a')!.floatMinutes,-1);
    assert.equal(impossible.targetVariance,1);
    p.backward!.finishBy=zero+4;
    p.tasks[2].duration=4;
    p.tasks.push(emptyMinuteTask('parent','Grupo',0));
    p.tasks[0].parentId='parent';
    p.tasks[1].parentId='parent';
    const tight=scheduleProfessional(p);
    assert.equal([...tight.byTask.values()].filter(t=>t.critical).length,3);
    assert.deepEqual(pair(tight.byTask.get('parent')!),[0,4]);
    p.dependencies.push({...p.dependencies[0],id:'ba',predecessorId:'b',successorId:'a'});
    assert.ok(scheduleProfessional(p).conflicts.some(c=>c.kind==='cycle'));
  });
  it('conserva una conversión reversible con historial y pliegue DST',()=>{
    const clock=new ProjectClock('Europe/Madrid');
    const before=newProfessionalPlan(clock.timeZone,zero);
    const target=clock.parseLocal('2026-10-25T02:30','later');
    const after:ProfessionalPlan={...before,engine:'working-minutes/v2',backward:{finishBy:target,useStart:false},tasks:[leaf('m',0)]};
    const delta=createPlanPatch(before,after,'Dirección');
    assert.deepEqual(applyPlanPatch(after,delta,'undo'),before);
    assert.deepEqual(applyPlanPatch(before,delta,'redo'),after);
    assert.equal(scheduleProfessional(after).byTask.get('m')!.start,target);
  });
});
