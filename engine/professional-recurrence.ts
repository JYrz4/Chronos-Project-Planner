import { cutsConflictWithDuration } from './professional-splits.js';
import { CalendarIndex, ProjectClock } from './professional-calendar.js';
import { emptyMinuteTask, engineForPlan, HORIZON_MINUTES, planningOrigin, type MinuteTask, type ProfessionalPlan } from './professional-types.js';
import { checkRule, type RecurrenceRule, type SeriesSlot, type SeriesTemplate, type TaskSeries } from './recurrence-model.js';
import { scheduleProfessional } from './professional-scheduler.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { createPlanPatch, HISTORY_MAX_BYTES } from './professional-history-stack.js';
import { taskTransition } from './management-validation.js';
import type { Management } from './management-types.js';
import { analyzeMinuteLoad } from './professional-resources.js';

const DAY=86400000;
const dayNum=(text:string)=>Date.parse(text.slice(0,10))/DAY;
const civil=(day:number)=>new Date(day*DAY).toISOString().slice(0,10);
const monday=(day:number)=>day-(new Date(day*DAY).getUTCDay()+6)%7;
export function expandRule(rule:RecurrenceRule, zone:string, origin:number) {
  checkRule(rule);
  const clock=new ProjectClock(zone);
  const start=dayNum(rule.start), first=new Date(start*DAY);
  const end=rule.until ? dayNum(rule.until) : Infinity;
  const time=rule.start.slice(10);
  const notes:string[]=[];
  const from=clock.parseLocal(rule.start,rule.fold);
  const maxDay=Math.floor((origin+HORIZON_MINUTES)/1440)+1;
  if (Math.abs(from-origin)>HORIZON_MINUTES || (rule.until && end>maxDay))
    throw Error('La serie supera el horizonte de 3.660 días respecto al ancla.');
  const dates=new Map<string,number>();
  const excluded=new Set(rule.exclude);
  function include(day:string, extra=false) {
    const nominal=day+time;
    let instant:number;
    try { instant=clock.parseLocal(nominal,rule.fold); }
    catch (e) {
      if (extra) throw e;
      notes.push(nominal+' · hora inexistente, no cuenta');
      return false;
    }
    if (Math.abs(instant-origin)>HORIZON_MINUTES) throw Error('Hay fechas fuera del horizonte del plan.');
    if (excluded.has(day)) notes.push(day+' · excluida');
    else dates.set(nominal,instant);
    if (dates.size>4999) throw Error('Demasiadas ocurrencias. Reserva una fila para el resumen y reduce el período.');
    return true;
  }
  let count=0;
  // Bounded civil traversal. Week and month offsets always refer to the original period.
  for(let n=start;n<=end && (!rule.count || count<rule.count);n++){
    if(n>maxDay) throw Error('El número solicitado no cabe en el horizonte. No se ha truncado la serie.');
    const d=new Date(n*DAY), wd=d.getUTCDay(), dom=d.getUTCDate();
    const years=d.getUTCFullYear()-first.getUTCFullYear();
    const months=years*12+d.getUTCMonth()-first.getUTCMonth();
    const ordinal=rule.ordinal===-1 ? new Date((n+7)*DAY).getUTCMonth()!==d.getUTCMonth()
      : Math.ceil(dom/7)===rule.ordinal;
    const matches=rule.frequency==='daily' ? (n-start)%rule.interval===0 :
      rule.frequency==='weekly' ? (monday(n)-monday(start))%(7*rule.interval)===0 && rule.weekdays.includes(wd) :
      rule.frequency==='monthly' ? months%rule.interval===0 &&
        (rule.ordinal===null ? dom===rule.day : wd===rule.weekdays[0] && ordinal) :
      years%rule.interval===0 && d.getUTCMonth()===first.getUTCMonth() && dom===first.getUTCDate();
    if(matches && include(civil(n))) count++;
  }
  for(const date of rule.add) include(date,true);
  return {dates:[...dates].sort(([a],[b])=>a<b?-1:1),notes};
}

export type SeriesEdit =
  | {scope:'create'|'all'|'future'; seriesId?:string; slotId?:string; rule:RecurrenceRule; template:SeriesTemplate; reset:boolean}
  | {scope:'single'; seriesId:string; slotId:string; title:string; duration:number; at:number}
  | {scope:'cancel'|'end'; seriesId:string; slotId?:string};

function inherited(series:TaskSeries,slot:SeriesSlot):MinuteTask {
  const {template,rule}=series.revisions[slot.revision];
  return {...emptyMinuteTask(slot.id,template.title,template.duration),owner:template.owner,
    calendarId:template.calendarId,basis:template.basis,assignments:structuredClone(template.assignments),parentId:series.id,
    constraint:rule.policy==='fixed' ? {kind:'MSO',at:slot.instant} : {kind:'ASAP',at:null}};
}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export function isSeriesException(task:MinuteTask,series:TaskSeries,slot:SeriesSlot) {
  return Boolean(task.cuts?.length) || !same(task,inherited(series,slot));
}

function available(plan:ProfessionalPlan,template:SeriesTemplate) {
  const index=new CalendarIndex(plan.timeZone,plan.calendars);
  const resources=new Map(plan.resources.map(r=>[r.id,r]));
  if(template.assignments.some(a=>!resources.has(a.resourceId))) throw Error('Revisa los recursos de la plantilla.');
  const participants=template.assignments.filter(a=>!a.ignoreCalendar).map(a=>resources.get(a.resourceId)!)
    .filter(r=>r.kind!=='material');
  const ids=new Set([plan.calendarId,template.calendarId??plan.calendarId]);
  return (at:number)=>{
    const day=Math.floor(at/1440);
    const inside=(part:{start:number;end:number})=>part.start<=at && at<part.end;
    return [...ids].every(id=>index.calendar(id)(day).some(inside)) &&
      participants.every(r=>index.capacity(r,plan.calendarId,day).some(p=>p.capacityPct>0 && inside(p)));
  };
}

export function previewSeries(plan:ProfessionalPlan,edit:SeriesEdit,management?:Management,
  uid:()=>string=()=>crypto.randomUUID()) {
  const old=plan.series?.find(s=>s.id===edit.seriesId);
  if(edit.scope!=='create'&&!old) throw Error('La serie ya no existe.');
  if(edit.scope==='create'&&old) throw Error('Ya existe la serie.');
  const series:TaskSeries=old ? structuredClone(old) :
    {id:uid(),zone:plan.timeZone,slots:[],revisions:[],ended:false};
  const items=new Map(plan.tasks.map(t=>[t.id,t]));
  const linked=new Set(plan.dependencies.flatMap(e=>[e.predecessorId,e.successorId]));
  const selected=series.slots.find(s=>s.id===edit.slotId);
  if((['cancel','single','future'].includes(edit.scope) || (edit.scope==='end' && edit.slotId!==undefined)) && selected?.state!=='active') throw Error('Selecciona una ocurrencia activa.');
  if(series.ended && edit.scope!=='all') throw Error('La serie ha finalizado. Reabre toda la serie.');
  const notes:string[]=[];
  const errors:string[]=[];
  const retired=new Set<string>();
  const changed=new Set<string>();
  const byNominal=new Map(series.slots.map(slot=>[slot.nominal,slot]));
  const initial=new Map((old?.slots??[]).map(s=>[s.id,s]));
  function remove(slot:SeriesSlot,state:SeriesSlot['state']){
    if(slot.state==='active'){
      const previous=initial.get(slot.id);
      if(previous && old && isSeriesException(items.get(slot.id)!,old,previous)){
        const hasCuts = Boolean(items.get(slot.id)?.cuts?.length);
        if('rule' in edit && !edit.reset) errors.push(slot.nominal+(hasCuts?' · ocurrencia dividida (excepción individual).':' · excepción individual.')+' Conserva la fecha o autoriza sustituir las excepciones.');
        else notes.push(slot.nominal+(hasCuts?' · se retirará una ocurrencia con divisiones temporales.':' · se retirará una excepción individual.'));
      }
      if(linked.has(slot.id)) errors.push(slot.nominal+' · tiene dependencias. Revisa los enlaces antes de cancelar.');
      items.delete(slot.id);
      retired.add(slot.id);
    }
    slot.state=state;
  }
  if(edit.scope==='single'){
    const task=items.get(selected!.id)!;
    if(task.manual || task.type!=='fixed-duration') throw Error('Edita esta tarea manual o dirigida por trabajo en el inspector de tareas.');
    if(cutsConflictWithDuration(task.cuts,edit.duration).length) throw Error('La nueva duración deja una pausa fuera de la tarea. Ajusta o une las divisiones primero.');
    items.set(task.id,{...task,title:edit.title,duration:edit.duration,constraint:{kind:'MSO',at:edit.at}});
    changed.add(task.id);
  } else if(edit.scope==='cancel') remove(selected!,'cancelled');
  else if(edit.scope==='end'){
    for(const slot of series.slots) if(slot.state==='active' && (!selected || slot.nominal>=selected.nominal)) remove(slot,'retired');
    series.ended=true;
  } else if('rule' in edit){
    const from=edit.scope==='future'?selected!.nominal:null;
    const {rule,template}=edit;
    if(from && rule.start<from) throw Error('El nuevo tramo debe empezar en la ocurrencia seleccionada o después.');
    const expansion=expandRule(rule,series.zone,planningOrigin(plan));
    if(!expansion.dates.length) throw Error('La regla no genera fechas. Revisa exclusiones o utiliza Finalizar.');
    notes.push(...expansion.notes);
    const nextVersion=series.revisions.length;
    series.revisions.push(structuredClone({rule,template,from}));
    series.ended=false;
    const keep=new Set(expansion.dates.map(([d])=>d));
    for(const slot of series.slots) {
      if(from && slot.nominal<from) continue;
      if(slot.state!=='cancelled'&&!keep.has(slot.nominal)) remove(slot,'retired');
    }
    const open=available(plan,template);
    let allocations=0;
    for(const [nominal,instant] of expansion.dates){
      let slot=byNominal.get(nominal);
      if(slot?.state==='cancelled') continue;
      if(!slot){
        slot={id:uid(),nominal,instant,revision:nextVersion,state:'retired'};
        series.slots.push(slot);
      }
      const current=items.get(slot.id);
      const prior=current ? inherited(series,slot) : undefined;
      slot.revision=nextVersion;
      slot.instant=instant;
      if(rule.policy==='skip' && !open(instant)) {
        remove(slot,'omitted');
        notes.push(nominal+' · fuera del calendario');
        continue;
      }
      slot.state='active';
      const fresh=inherited(series,slot);
      let task=fresh;
      if(current && prior){
        // Keep task-only fields and override groups. Never clone execution or economics.
        const use=(key:keyof MinuteTask)=>edit.reset || same(current[key],prior[key]);
        const quantity=current.type==='fixed-duration' && !current.manual;
        task={...current,title:use('title')?fresh.title:current.title,owner:use('owner')?fresh.owner:current.owner,
          duration:quantity&&use('duration')?fresh.duration:current.duration,
          basis:quantity&&use('basis')?fresh.basis:current.basis,
          calendarId:use('calendarId')?fresh.calendarId:current.calendarId,
          assignments:use('assignments')?fresh.assignments:current.assignments,
          constraint:!current.manual&&use('constraint')?fresh.constraint:current.constraint};
        if (current.cuts?.length && cutsConflictWithDuration(current.cuts, task.duration).length) {
          errors.push(slot.nominal + ' · la nueva duración es incompatible con sus pausas individuales.');
          task = { ...task, duration: current.duration };
        }
        if(!same(current,task)||initial.get(slot.id)?.instant!==instant) changed.add(task.id);
      }
      // Bound allocation while materializing, before allocating the rest of a large series.
      allocations+=task.assignments.length;
      if(allocations>25000) throw Error('La serie supera las 25.000 asignaciones. Reduce fechas o recursos.');
      items.set(slot.id,task);
    }
  }
  series.slots.sort((a,b)=>a.nominal.localeCompare(b.nominal));
  const active=series.slots.filter(s=>s.state==='active');
  const group=items.get(series.id)??emptyMinuteTask(series.id,'',0);
  const title=series.revisions.at(-1)!.template.title;
  const rows=active.length?[{...group,title},...active.map(s=>items.get(s.id)!)]:[];
  const tasks:MinuteTask[]=[];
  for(const task of plan.tasks){
    if(task.id===series.id) tasks.push(...rows);
    else if(task.parentId!==series.id) tasks.push(task);
  }
  if(!items.has(series.id)) tasks.push(...rows);
  const nextSeries = old ? plan.series!.map(s=>s.id===series.id?series:s) : [...(plan.series??[]),series];
  const next:ProfessionalPlan={...plan,engine:engineForPlan({backward:plan.backward,series:nextSeries,tasks,leveling:plan.leveling,resourceGroups:plan.resourceGroups,resources:plan.resources}),tasks,
    series:nextSeries};
  // Linked removals cannot commit. Keep the diagnostic preview schedulable.
  if(retired.size) next.dependencies=plan.dependencies.filter(e=>!retired.has(e.predecessorId)&&!retired.has(e.successorId));
  const checked=validateProfessionalPlan(next);
  if('error' in checked) throw Error(checked.error+' Máximos globales de 5.000 tareas, 25.000 enlaces y 25.000 asignaciones.');
  const protectedError=taskTransition(plan,next,management);
  if(protectedError) errors.push(protectedError);
  const patch=createPlanPatch(plan,next,'Recurrencia · '+title);
  if(patch.approxBytes>HISTORY_MAX_BYTES) errors.push('El cambio no cabe en el historial de 8 MiB. Reduce la serie.');
  const schedule=scheduleProfessional(next);
  const names=new Map(tasks.map(t=>[t.id,t.title]));
  for(const c of schedule.conflicts) (c.severity==='error'?errors:notes).push((names.get(c.taskIds[0])??'Plan')+' · '+c.message);
  if(schedule.valid && next.resources.length){
    const load=analyzeMinuteLoad(next,schedule);
    if(!load.complete || load.resources.some(r=>r.excessMinutes>0)) notes.push('Revisa la carga de recursos. Hay sobreasignación o el análisis está incompleto.');
  }
  const clock=new ProjectClock(series.zone);
  const entries=series.slots.map(s=>{
    const row=schedule.byTask.get(s.id);
    const status=s.state==='omitted'?'Omitida':s.state==='cancelled'?'Cancelada':
      s.state==='retired'?'Retirada':!initial.has(s.id)||initial.get(s.id)?.state!=='active'?'Creada':changed.has(s.id)?'Modificada':'Conservada';
    return {id:s.id,nominal:s.nominal,status,start:row?clock.localText(row.start):null,
      moved:!!row && row.start!==s.instant,exception:!!row && isSeriesException(items.get(s.id)!,series,s)};
  });
  return {series,plan:next,patch,schedule,entries,notes,errors};
}
