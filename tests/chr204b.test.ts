import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync,strFromU8} from 'fflate';
import {newProfessionalPlan} from '../engine/professional-types.js';
import {createMinuteProject} from '../engine/professional-conversion.js';
import {expandRule,previewSeries} from '../engine/professional-recurrence.js';
import {type RecurrenceRule,type SeriesTemplate} from '../engine/recurrence-model.js';
import {applyPlanPatch} from '../engine/professional-history-stack.js';
import {validateProfessionalPlan} from '../engine/professional-validation.js';
import {directionCommand,duplicateTasksCommand} from '../engine/professional-commands.js';
import {scheduleProfessional} from '../engine/professional-scheduler.js';
import {taskTransition} from '../engine/management-validation.js';
import {newManagement} from '../engine/management-types.js';
import {makeScenario} from '../engine/management-planning.js';
import {exportProfessionalCsv} from '../engine/professional-csv.js';
import {exportProfessionalXlsx} from '../engine/professional-xlsx.js';
import {exportMspdiXml,importMspdiProject} from '../engine/mspdi.js';
import {DraftJournal} from '../src/app/services/drafts.js';

const zero=Date.UTC(2026,0,5,8)/60000;
const plan=()=>newProfessionalPlan('UTC',zero);
const template:SeriesTemplate={title:'Control',duration:60,owner:'',assignments:[],basis:'working',calendarId:null};
const rule:RecurrenceRule={start:'2026-01-05T09:00',frequency:'daily',interval:1,weekdays:[],
  ordinal:null,day:5,count:4,until:null,add:[],exclude:[],fold:'earlier',policy:'next'};
const create={scope:'create' as const,template,rule,reset:false};
const days=(r:Partial<RecurrenceRule>)=>expandRule({...rule,...r},'UTC',zero).dates.map(([s])=>s.slice(0,10));
describe('CHR-204-B',()=>{
  it('oráculo mensual por salto directo al mes y selección dentro de él',()=>{
    let trials=0;
    for(const interval of [1,2,3,5]) for(let month=0;month<12;month++){
      const start=new Date(Date.UTC(2024,month,1)).toISOString().slice(0,10)+'T09:00';
      for(const ordinal of [null,1,2,3,4,5,-1]){
        for(const target of ordinal===null?[29,30,31]:[0,1,2,3,4,5,6]){
          const expected:string[]=[];
          for(let offset=0;offset<36;offset+=interval){
            const last=new Date(Date.UTC(2024,month+offset+1,0)).getUTCDate();
            const monthDays=Array.from({length:last},(_,i)=>new Date(Date.UTC(2024,month+offset,i+1)));
            const choice=ordinal===null?monthDays[target-1]:
              monthDays.filter(d=>d.getUTCDay()===target).at(ordinal===-1?-1:ordinal-1);
            if(choice) expected.push(choice.toISOString().slice(0,10));
          }
          const until=new Date(Date.UTC(2027,month,0)).toISOString().slice(0,10);
          assert.deepEqual(days({start,frequency:'monthly',until,count:null,interval,ordinal,
            weekdays:ordinal===null?[]:[target],day:ordinal===null?target:1}),expected);
          trials++;
        }
      }
    }
    assert.equal(trials,2160);
  });
  it('años bisiestos y semanas desde lunes cruzando diciembre',()=>{
    assert.deepEqual(days({start:'2024-02-29T09:00',frequency:'yearly',count:3}),['2024-02-29','2028-02-29','2032-02-29']);
    assert.deepEqual(days({start:'2026-12-30T09:00',frequency:'weekly',weekdays:[1,0],interval:2}),
      ['2027-01-03','2027-01-11','2027-01-17','2027-01-25']);
  });
  it('exclusión prevalece incluso sobre fechas extra y consume una posición',()=>{
    assert.deepEqual(days({exclude:['2026-01-06'],add:['2026-01-06','2026-01-08','2026-01-11']}),
      ['2026-01-05','2026-01-07','2026-01-08','2026-01-11']);
  });
  it('Madrid omite huecos, declara ambigüedad y permite elegir el instante',()=>{
    const expand=(r:Partial<RecurrenceRule>)=>expandRule({...rule,...r},'Europe/Madrid',zero);
    const spring=expand({start:'2026-03-28T02:30',count:2});
    assert.equal(spring.dates[1][0],'2026-03-30T02:30');
    assert.equal(spring.notes.length,1);
    const start='2026-10-25T02:30';
    assert.equal(expand({start,fold:'later'}).dates[0][1]-expand({start}).dates[0][1],60);
    assert.throws(()=>expand({start:'2026-03-29T02:30'}));
  });
  it('rechaza reglas ilimitadas, imposibles de completar y cantidades excesivas',()=>{
    for(const r of [{count:null},{count:5000},{until:'2026-01-06'},{interval:0},{count:4999},{start:'2026-02-30T08:30'}])
      assert.throws(()=>days(r));
    assert.throws(()=>days({frequency:'monthly',interval:12,start:'2026-02-01T09:00',day:31}));
  });
  it('festivo y fin de semana distinguen desplazar, omitir y fijar',()=>{
    const p=plan();
    p.calendars[0].exceptions.push({date:'2026-01-05',shifts:[],label:'Cierre'});
    for(const policy of ['next','fixed','skip'] as const){
      const result=previewSeries(p,{...create,rule:{...rule,count:7,policy}});
      if(policy==='fixed') assert.ok(result.errors.length);
      else if(policy==='skip') assert.equal(result.plan.tasks.length,5);
      else assert.equal(result.entries.filter(e=>e.moved).length,3);
    }
  });
  it('migración bajo demanda y parches inversos exactos de ambos motores',()=>{
    for(const reverse of [false,true]){
      const p=plan();
      if(reverse){p.engine='working-minutes/v2';p.backward={finishBy:zero+7*1440,useStart:false};}
      const snapshot=structuredClone(p);
      const q=previewSeries(p,create);
      assert.deepEqual(p,snapshot);
      assert.deepEqual(q.errors,[]);
      assert.equal(q.plan.engine,'working-minutes/v3');
      assert.deepEqual(applyPlanPatch(q.plan,q.patch,'undo'),p);
      assert.deepEqual(applyPlanPatch(p,q.patch,'redo'),q.plan);
      const change=directionCommand(q.plan,reverse?undefined:{finishBy:zero+7*1440,useStart:true},zero,true);
      assert.ok(change.ok);
      assert.equal(change.plan.engine,'working-minutes/v3');
      assert.deepEqual(change.plan.series,q.plan.series);
    }
  });
  it('80 revisiones por progresión aritmética conservan IDs incluso al reactivar y respetan cancelaciones',()=>{
    const q=previewSeries(plan(),create);
    const seriesId=q.series.id, slotId=q.series.slots[2].id;
    let p=previewSeries(q.plan,{scope:'cancel',seriesId,slotId}).plan;
    const ids=new Map(q.series.slots.map(s=>[s.instant,s.id]));
    for(let i=0;i<80;i++){
      const interval=i%5+1, count=3+(i*17)%19;
      const result=previewSeries(p,{...create,scope:'all',seriesId,rule:{...rule,interval,count}});
      assert.deepEqual(result.errors,[]);
      const expect=Array.from({length:count},(_,j)=>zero+60+j*1440*interval).filter(t=>t!==zero+60+2*1440);
      assert.deepEqual(result.series.slots.filter(s=>s.state==='active').map(s=>s.instant),expect);
      for(const s of result.series.slots){
        if(ids.has(s.instant)) assert.equal(s.id,ids.get(s.instant));
        ids.set(s.instant,s.id);
      }
      assert.deepEqual(applyPlanPatch(result.plan,result.patch,'undo'),p);
      p=result.plan;
    }
  });
  it('una excepción protegida no desaparece por cambio de frecuencia y el corte conserva el pasado',()=>{
    const q=previewSeries(plan(),create), seriesId=q.series.id, slotId=q.series.slots[1].id;
    const single=previewSeries(q.plan,{scope:'single',seriesId,slotId,title:'Especial',duration:30,at:zero+1500});
    const edit={...create,scope:'all' as const,seriesId,rule:{...rule,interval:2}};
    assert.ok(previewSeries(single.plan,edit).errors.length);
    assert.deepEqual(previewSeries(single.plan,{...edit,reset:true}).errors,[]);
    const stopped=previewSeries(single.plan,{scope:'end',seriesId,slotId:q.series.slots[2].id});
    assert.equal(stopped.series.ended,true);
    assert.deepEqual(stopped.plan.tasks.slice(1),single.plan.tasks.slice(1,3));
    assert.throws(()=>previewSeries(single.plan,{scope:'end',seriesId,slotId:'missing'}));
  });
  it('bloquea retirada con enlaces, objetivos incompatibles y ciclos',()=>{
    const q=previewSeries(plan(),create);
    const [a,b]=q.series.slots;
    for(const type of ['FS','SS','FF','SF'] as const){
      const p=structuredClone(q.plan);
      p.dependencies=[{id:'e',predecessorId:a.id,successorId:b.id,basis:'elapsed',lag:type==='SF'?-15:2880,type}];
      const result=scheduleProfessional(p);
      assert.ok(result.valid);
      if(type!=='SF') assert.ok(result.byTask.get(b.id)!.start>b.instant);
      assert.ok(previewSeries(p,{scope:'cancel',seriesId:q.series.id,slotId:a.id}).errors.length);
      p.dependencies.push({...p.dependencies[0],id:'f',predecessorId:b.id,successorId:a.id});
      assert.ok(scheduleProfessional(p).conflicts.some(c=>c.kind==='cycle'&&c.severity==='error'));
    }
    const p=plan();p.engine='working-minutes/v2';p.backward={finishBy:zero+90,useStart:false};
    assert.ok(previewSeries(p,create).errors.length);
  });
  it('hitos, excepciones manuales y duplicación desvinculada',()=>{
    const q=previewSeries(plan(),{...create,template:{...template,duration:0,basis:'elapsed'}});
    assert.deepEqual(q.errors,[]);
    const a=q.series.slots[0];
    const row=q.schedule.byTask.get(a.id)!;
    assert.equal(row.start,row.end);
    q.plan.tasks[1].manual={start:zero+20,end:zero+20};
    const updated=previewSeries(q.plan,{...create,scope:'all',seriesId:q.series.id});
    assert.deepEqual(updated.plan.tasks[1].manual,q.plan.tasks[1].manual);
    const copy=duplicateTasksCommand(q.plan,[a.id]);
    assert.ok(copy.ok);
    assert.deepEqual(copy.plan.series,q.plan.series);
    assert.equal(copy.plan.tasks.find(t=>!q.plan.tasks.some(o=>o.id===t.id))?.parentId,null);
  });
  it('rechaza metadatos manipulados y reasignación de identidad',()=>{
    const q=previewSeries(plan(),create);
    for(const mutate of [(p:typeof q.plan)=>p.series![0].slots[0].instant++,
      (p:typeof q.plan)=>p.series![0].slots[0].id='missing',
      (p:typeof q.plan)=>Object.assign(p.series![0].revisions[0].template,{id:'x'}),
      (p:typeof q.plan)=>p.series![0].zone='Europe/Madrid']){
      const p=structuredClone(q.plan);mutate(p);
      assert.ok('error' in validateProfessionalPlan(p));
    }
    const p=structuredClone(q.plan);
    [p.series![0].slots[0].id,p.series![0].slots[1].id]=[p.tasks[2].id,p.tasks[1].id];
    assert.ok(taskTransition(q.plan,p));
  });
  it('protege abonos, ejecución, compromisos, riesgos e incidencias sin alterar su valor',()=>{
    const q=previewSeries(plan(),create);
    const seriesId=q.series.id,taskId=q.series.slots[0].id;
    const common={id:'a',taskId,at:zero,description:'Control'};
    for(let i=0;i<5;i++){
      const m=newManagement(zero,'EUR');
      const entry={...common,recordedAt:'2026-01-05T08:00:00Z',source:'Prueba',replaces:null};
      if(i===0) m.execution.push({...entry,kind:'cost',amount:-350,costType:'fixed',commitmentId:null,resourceId:null});
      if(i===1) m.execution.push({...entry,kind:'progress',physical:10,state:'active',actualStart:zero,actualFinish:null});
      if(i===2) m.commitments.push({...common,amount:900});
      if(i===3) m.risks.push({...common,category:'x',owner:'',prevention:'',contingency:'',reviewAt:null,
        probability:2,impact:1,state:'open',taskIds:[taskId]});
      if(i===4) m.issues.push({...common,owner:'',severity:1,delay:null,cost:null,action:'',state:'open',taskIds:[taskId]});
      const saved=structuredClone(m);
      assert.ok(previewSeries(q.plan,{scope:'cancel',seriesId,slotId:taskId},m).errors.length);
      const change=previewSeries(q.plan,{...create,scope:'all',seriesId,template:{...template,duration:20}},m);
      assert.deepEqual(change.errors,[]);
      assert.equal(change.plan.tasks[1].id,taskId);
      assert.deepEqual(saved,m);
    }
  });
  it('comprueba límites acumulados y el calendario del recurso antes de confirmar',()=>{
    const p=plan();
    p.calendars.push({...structuredClone(p.calendars[0]),id:'closed',exceptions:[{date:'2026-01-05',label:'Cierre',shifts:[]}]});
    p.resources=Array.from({length:10},(_,i)=>({id:'r'+i,name:'Recurso '+i,kind:'person',calendarId:'closed',
      capacityPct:100,rate:null,unit:'',availability:[]}));
    const edit={...create,template:{...template,assignments:p.resources.map(r=>({resourceId:r.id,amount:50}))}};
    const q=previewSeries(p,{...edit,rule:{...rule,policy:'skip'}});
    assert.equal(q.entries[0].status,'Omitida');
    assert.equal(q.entries[1].status,'Creada');
    assert.throws(()=>previewSeries(p,{...edit,rule:{...rule,count:2501}}),/25.000/);
  });
  it('escenario, borrador, CSV, XLSX y pérdida explícita al materializar XML',()=>{
    const q=previewSeries(plan(),create);
    const project={...createMinuteProject('Prueba','2026-01-05T08:00','UTC'),revision:1,lineage:'test',
      modelVersion:4 as const,management:newManagement(zero,'EUR'),professionalPlan:q.plan};
    const scenario=makeScenario(project,'Alternativa');
    assert.deepEqual(scenario.professionalPlan,q.plan);
    assert.notEqual(scenario.professionalPlan,q.plan);
    const map=new Map<string,string>();
    const journal=new DraftJournal({getItem:(k:string)=>map.get(k),setItem:(k:string,v:string)=>map.set(k,v)} as unknown as Storage);
    assert.deepEqual(journal.read(journal.write(project).storageKey)?.project.professionalPlan,q.plan);
    assert.ok(exportProfessionalCsv(project,{dataset:'tasks'}).content.includes(q.series.id));
    const files=unzipSync(exportProfessionalXlsx(project));
    assert.ok(Object.entries(files).some(([k,v])=>k.endsWith('.xml')&&strFromU8(v).includes(q.series.id)));
    const xml=exportMspdiXml(project);
    assert.ok(xml.compatibility.warnings.some(w=>w.includes('recurrencias')));
    const back=importMspdiProject(xml.xml,{timeZone:'UTC',confirmedTimeZone:true});
    assert.equal(back.project.professionalPlan!.series,undefined);
    assert.deepEqual([...back.schedule.byTask.values()].map(t=>t.start).sort(),[...q.schedule.byTask.values()].map(t=>t.start).sort());
  });
});
