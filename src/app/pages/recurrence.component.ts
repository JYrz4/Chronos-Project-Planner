import { Component, OnInit, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ProjectClock } from '../../../engine/professional-calendar.js';
import { previewSeries, type SeriesEdit } from '../../../engine/professional-recurrence.js';
import { seriesIndex, type RecurrenceRule, type SeriesTemplate, type TaskSeries } from '../../../engine/recurrence-model.js';
import type { ChronosProject } from '../../../engine/types.js';

export type SeriesProposal = { base: ChronosProject; result: ReturnType<typeof previewSeries> };

@Component({
  selector:'app-recurrence',
  standalone:true,
  imports:[FormsModule],
  templateUrl:'./recurrence.component.html',
  styleUrl:'./recurrence.component.css',
})
export class RecurrenceComponent implements OnInit {
  readonly project=input.required<ChronosProject>();
  readonly selected=input<string|null>(null);
  readonly busy=input(false);
  readonly apply=output<SeriesProposal>();
  readonly close=output<void>();
  readonly days=['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
  readonly order=[1,2,3,4,5,6,0];
  base!:ChronosProject;
  series?:TaskSeries;
  scope:SeriesEdit['scope']|'stop'|''='create';
  slotId='';
  activeSlots:TaskSeries['slots']=[];
  slotPage=0;
  goToGroup(page:number){
    this.slotPage=page;
    this.slotId=this.activeSlots[page*50].id;
    this.load();
  }
  singleAt='';
  rule!:RecurrenceRule;
  template!:SeriesTemplate;
  ordinal=0;
  weekday=1;
  exclusions='';
  extras='';
  untilMode=false;
  reset=false;
  resource='';
  units=100;
  proposal?:SeriesProposal;
  error='';
  page=0;
  counts='';
  get plan(){return this.base.professionalPlan!;}
  ngOnInit(){
    this.base=this.project();
    const item=seriesIndex(this.plan).get(this.selected()??'');
    this.choose(item?.series.id??'',item?.slot?.id);
  }
  choose(id:string,slotId?:string){
    this.series=this.plan.series?.find(s=>s.id===id);
    this.activeSlots=this.series?.slots.filter(s=>s.state==='active')??[];
    this.slotId=slotId??this.activeSlots[0]?.id??'';
    this.slotPage=Math.max(0,Math.floor(this.activeSlots.findIndex(s=>s.id===this.slotId)/50));
    this.scope=this.series?'':'create';
    this.load();
  }
  clear(){this.error='';this.proposal=undefined;}
  load(){
    this.clear();
    this.reset=false;
    const clock=new ProjectClock(this.plan.timeZone);
    const slot=this.series?.slots.find(s=>s.id===this.slotId);
    const revision=slot && (this.scope==='single'||this.scope==='future') ?
      this.series?.revisions[slot.revision] : this.series?.revisions.at(-1);
    const start=clock.localText(this.plan.backward?.finishBy??this.plan.start);
    this.rule=revision?structuredClone(revision.rule):{
      start,frequency:'weekly',interval:1,day:Number(start.slice(8,10)),weekdays:[new Date(start+'Z').getUTCDay()],
      ordinal:null,count:4,until:null,add:[],exclude:[],fold:'earlier',policy:'next'
    };
    this.template=revision?structuredClone(revision.template):{title:'',duration:60,owner:'',calendarId:null,basis:'working',assignments:[]};
    if(this.scope==='future' && slot){
      this.rule.start=slot.nominal;
      this.rule.add=this.rule.add.filter(d=>d>=slot.nominal.slice(0,10));
      if(this.rule.count) this.rule.count=this.series!.slots.filter(s=>s.state==='active'&&s.nominal>=slot.nominal).length;
    }
    const task=this.plan.tasks.find(t=>t.id===this.slotId);
    if(this.scope==='single' && slot && task){
      this.template.title=task.title;
      this.template.duration=task.duration;
      this.singleAt=task.constraint.kind==='MSO'?clock.localText(task.constraint.at!):slot.nominal;
    }
    this.ordinal=this.rule.ordinal??0;
    this.weekday=this.rule.weekdays[0]??1;
    this.exclusions=this.rule.exclude.join(', ');
    this.extras=this.rule.add.join(', ');
    this.untilMode=!!this.rule.until;
  }
  toggle(day:number){
    const days=this.rule.weekdays;
    this.rule.weekdays=days.includes(day)?days.filter(d=>d!==day):[...days,day];
  }
  add(){
    if(!this.resource || this.template.assignments.some(a=>a.resourceId===this.resource)) return;
    this.template.assignments.push({resourceId:this.resource,amount:this.units});
    this.resource='';
    this.clear();
  }
  name(id:string){return this.plan.resources.find(r=>r.id===id)?.name;}
  preview(){
    this.clear();
    try {
      if(!this.scope) throw Error('Selecciona el ámbito de edición.');
      const seriesId=this.series?.id;
      const slotId=this.slotId;
      let edit:SeriesEdit;
      if(this.scope==='single'){
        edit={scope:'single',seriesId:seriesId!,slotId,title:this.template.title,duration:this.template.duration,
          at:new ProjectClock(this.plan.timeZone).parseLocal(this.singleAt,this.rule.fold)};
      }else if(this.scope==='end'||this.scope==='stop'||this.scope==='cancel'){
        edit={scope:this.scope==='cancel'?'cancel':'end',seriesId:seriesId!,slotId:this.scope==='end'?undefined:slotId};
      }else{
        const list=(text:string)=>text.split(/[,;\s]+/).filter(Boolean);
        const rule=structuredClone(this.rule);
        rule.ordinal=rule.frequency==='monthly' && this.ordinal ? this.ordinal:null;
        if(rule.ordinal) rule.weekdays=[this.weekday];
        if(rule.frequency!=='monthly'||rule.ordinal) rule.day=Number(rule.start.slice(8,10));
        rule.exclude=list(this.exclusions);
        rule.add=list(this.extras);
        if(this.untilMode) rule.count=null;
        else rule.until=null;
        edit={scope:this.scope,seriesId,slotId,rule,template:this.template,reset:this.reset};
      }
      const result=previewSeries(this.plan,edit,this.base.management);
      this.proposal={result,base:this.base};
      this.page=0;
      const counts=new Map<string,number>();
      const previous=new Map(this.series?.slots.map(slot=>[slot.id,slot.state]));
      for(const row of result.entries){
        const state=previous.get(row.id);
        const historic=(state==='cancelled'&&row.status==='Cancelada') ||
          (state==='retired'&&row.status==='Retirada') || (state==='omitted'&&row.status==='Omitida');
        const label=historic?'Inactiva sin cambios':row.status;
        counts.set(label,(counts.get(label)??0)+1);
      }
      this.counts=[...counts].map(([key,n])=>key+' '+n).join(' · ');
    }catch(e){this.error=e instanceof Error?e.message:'Revisa los datos de la serie.';}
  }
}
