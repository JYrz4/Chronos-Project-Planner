import {createPlanPatch, textOnlyPatch} from '../engine/professional-history-stack.js';
import assert from 'node:assert/strict';
import {it} from 'node:test';
import {captureEconomicBaseline, projectEconomics} from '../engine/management-economics.js';
import {newManagement} from '../engine/management-types.js';
import {makeScenario, previewRemaining} from '../engine/management-planning.js';
import {exportMspdiXml, importMspdiProject} from '../engine/mspdi.js';
import {createMinuteProject} from '../engine/professional-conversion.js';
import {directionCommand, dragTaskBarCommand} from '../engine/professional-commands.js';
import {readLag} from '../engine/professional-input.js';
import {exportProfessionalCsv} from '../engine/professional-csv.js';
import {ProjectClock} from '../engine/professional-calendar.js';
import {scheduleProfessional} from '../engine/professional-scheduler.js';
import {emptyMinuteTask, newProfessionalPlan, type ProfessionalPlan} from '../engine/professional-types.js';
import {validateProjectPayload} from '../engine/validation.js';
const at=(s:string)=>Date.parse(s+'Z')/60000;
const ref=at('2026-11-02T08:00');
function convert(plan:ProfessionalPlan,finishBy:number,useStart=false){
  const cmd=directionCommand(plan,{finishBy,useStart},plan.start,true);
  assert.ok(cmd.ok);
  return cmd.plan;
}

it('CHR-204-A · trabajo y unidades fijos, ausencias, festivo, plazo y traslación semanal',()=>{
  const p=newProfessionalPlan('UTC',ref);
  p.resources=[{id:'r',kind:'person',name:'Ana',unit:'',calendarId:null,capacityPct:100,rate:null,
    availability:[{start:at('2026-11-04T15:00'),end:at('2026-11-04T17:00'),capacityPct:0}]}];
  p.calendars[0].exceptions=[{date:'2026-11-03',label:'Festivo',shifts:[]}];
  for(const type of ['fixed-work','fixed-units'] as const){
    p.tasks=[{...emptyMinuteTask('a','Trabajo',1),type,work:210,assignments:[{resourceId:'r',amount:50}],deadline:ref}];
    const plan=structuredClone(convert(p,at('2026-11-04T17:00')));
    const result=scheduleProfessional(plan);
    assert.ok(result.valid);
    assert.equal(result.start,at('2026-11-02T16:00'));
    assert.equal(result.finish,at('2026-11-04T15:00'));
    assert.equal(result.byTask.get('a')!.workingMinutes,420);
    assert.equal(result.byTask.get('a')!.workMinutes,210);
    assert.equal(result.conflicts[0].severity,'warning');
    plan.resources[0].availability=[];
    plan.calendars[0].exceptions=[];
    const first=scheduleProfessional(plan);
    plan.backward!.finishBy+=10080;
    const second=scheduleProfessional(plan);
    assert.equal(second.start-first.start,10080);
    assert.equal(second.finish-first.finish,10080);
    plan.resources[0].availability=[{start:at('2026-11-04T15:00'),end:at('2026-11-04T17:00'),capacityPct:0}];
    plan.calendars[0].exceptions=[{date:'2026-11-03',label:'Festivo',shifts:[]}];
  }
});

it('CHR-204-A · medianoche y ambos saltos DST, elapsed continuo con participante',()=>{
  const clock=new ProjectClock('Europe/Madrid');
  for(const [date,minutes] of [['2026-03-29',300],['2026-10-25',420]] as const){
    const target=clock.parseLocal(date+'T04:00');
    const p=newProfessionalPlan(clock.timeZone,target+1440);
    p.calendars[0].week=Array.from({length:7},()=>[{start:1320,end:1680}]);
    p.resources=[{id:'r',kind:'equipment',name:'Grúa',unit:'',calendarId:null,capacityPct:100,rate:null,availability:[]}];
    p.tasks=[{...emptyMinuteTask('a','Noche',minutes),basis:'elapsed',assignments:[{resourceId:'r',amount:100}]}];
    const actual=scheduleProfessional(convert(p,target));
    assert.ok(actual.valid);
    assert.equal(actual.start,target-minutes);
    assert.equal(actual.finish,target);
    assert.match(clock.localText(actual.start),/T22:00$/);
  }
});

it('CHR-204-A · historia, EVM, previsión y escenarios permanecen separados del cálculo vivo',()=>{
  const original=createMinuteProject('Prueba','2026-11-02T08:00','UTC');
  const p=original.professionalPlan!;
  p.tasks=[emptyMinuteTask('a','Ensayo',60)];
  const m=newManagement(ref+30,'EUR');
  const stamp='2026-11-02T08:30:00.000Z';
  m.budgets=[{taskId:'a',total:10000,fixed:1000,source:'Prueba'}];
  const common={taskId:'a',at:ref+30,recordedAt:stamp,replaces:null,source:'Prueba'};
  m.execution=[
    {...common,id:'x',kind:'progress',physical:5000,state:'active',actualStart:ref,actualFinish:null},
    {...common,id:'y',kind:'cost',amount:2500,costType:'work',resourceId:null,commitmentId:null},
    {...common,id:'z',kind:'remaining',duration:30,work:null},
  ];
  m.baselines=[captureEconomicBaseline(p,m,scheduleProfessional(p),'base','Antes',stamp)];
  m.activeBaselineId='base';
  m.forecast=previewRemaining(p,m,stamp).forecast;
  assert.ok(m.forecast);
  const old=structuredClone(m);
  const plan=convert(p,ref+1440+540);
  const project={...original,professionalPlan:plan,management:m,modelVersion:4 as const,revision:1,lineage:'lineage1'};
  const valid=validateProjectPayload(JSON.parse(JSON.stringify(project)));
  assert.ok(valid.ok,valid.ok?'':valid.errors.join(' '));
  const result=projectEconomics(plan,m,scheduleProfessional(plan),m.statusAt);
  assert.equal(result.evm!.pv,5000);
  assert.equal(result.evm!.ev,5000);
  assert.equal(result.evm!.ac,2500);
  assert.equal(result.evm!.cpi,2);
  assert.equal(makeScenario(project,'Copia').professionalPlan!.backward!.finishBy,plan.backward!.finishBy);
  assert.equal(makeScenario(project,'Histórico','base').professionalPlan!.backward,undefined);
  assert.equal(previewRemaining(plan,m,stamp).forecast?.finish,plan.backward!.finishBy);
  assert.deepEqual(m,old);
});

it('CHR-204-A · objetivo distinto del cierre efectivo, XML y CSV y porcentaje explícito',()=>{
  const project=createMinuteProject('Prueba','2026-11-02T08:00','UTC');
  const p=project.professionalPlan!;
  p.tasks=[emptyMinuteTask('a','A',60)];
  const plan=project.professionalPlan=convert(p,at('2026-11-08T17:00'),true);
  assert.equal(readLag('-12,5%','working',plan,120),-15);
  assert.throws(()=>readLag('10%','elapsed',plan,3));
  const xml=exportMspdiXml(project);
  assert.match(xml.xml,/<ScheduleFromStart>0<\/ScheduleFromStart>/);
  assert.ok(xml.compatibility.warnings.some(w=>w.includes('inicio mínimo')));
  const result=importMspdiProject(xml.xml,{timeZone:'UTC',confirmedTimeZone:true});
  assert.equal(result.project.professionalPlan!.backward!.finishBy,plan.backward!.finishBy);
  assert.equal(result.schedule.finish,at('2026-11-06T17:00'));
  assert.match(exportProfessionalCsv(project,{dataset:'tasks'}).content,/Inversa;2026-11-08T17:00/);
});

it('CHR-204-A · dos ramas críticas, arista redundante, arrastre y preferencias sin mínimo',()=>{
  const p=newProfessionalPlan('UTC',ref);
  p.tasks=['a','b','c','d'].map(id=>emptyMinuteTask(id,id,60));
  p.dependencies=[['a','b'],['c','d'],['a','d']].map(([a,b],i)=>({id:a+b,predecessorId:a,successorId:b,
    type:'FS',basis:'elapsed',lag:i===2?-15:0}));
  const plan=convert(p,ref+120,true);
  const s=scheduleProfessional(plan);
  assert.ok(s.valid);
  assert.equal([...s.byTask.values()].filter(t=>t.critical).length,4);
  assert.deepEqual([...s.byTask.get('a')!.drivingEdges!],['ab']);
  const loose=structuredClone(convert(p,ref+180));
  const timing=scheduleProfessional(loose).byTask.get('a')!;
  const cmd=dragTaskBarCommand(loose,'a',timing,'move',-30,1,new Map(),{confirmSemanticChange:true});
  assert.ok(cmd.ok);
  assert.equal(scheduleProfessional(cmd.plan).byTask.get('a')!.start,timing.start-30);
  loose.tasks[0].constraint.kind='ASAP';
  assert.ok(scheduleProfessional(loose).conflicts.some(c=>c.kind==='preference'));
});

it('CHR-204-A · sólo los campos de texto permiten reutilizar la factibilidad',()=>{
  const p=newProfessionalPlan('UTC',ref);
  p.tasks=[emptyMinuteTask('a','Antes',30)];
  const plan=convert(p,ref+60);
  const rename={...plan,tasks:[{...plan.tasks[0],title:'Después'}]};
  assert.ok(textOnlyPatch(createPlanPatch(plan,rename,'Título')));
  for(const other of [{...rename,start:ref+1},{...rename,backward:{finishBy:ref+30,useStart:true}},
    {...rename,tasks:[{...rename.tasks[0],duration:90}]}]){
    assert.equal(textOnlyPatch(createPlanPatch(plan,other,'Cambio mixto')),false);
  }
});
