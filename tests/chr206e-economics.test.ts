import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { aggregatePortfolioByCurrency, computePortfolioEconomics, convertMinorExact, exportPortfolioEconomicsCsv, exportPortfolioEconomicsXlsx, pickFxRate, roundDivBigInt, validPortfolioFxRate, type PortfolioFxRate } from '../engine/portfolio-economics.js';
import { captureEconomicBaseline } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import type { PortfolioMembershipRecord, PortfolioRecord, ProgramRecord } from '../engine/portfolio-types.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';

const start = Date.UTC(2026, 2, 2, 8) / 60000;
const asOfIso = '2026-03-02T10:00:00Z';
const stamp = '2026-03-01T12:00:00Z';
const entry = (id: string) => ({ id, taskId: 'a', at: start+120, recordedAt: stamp, replaces: null, source: 'fixture' });
function project(id: string, currency: string, budget=1_000_000, physical=4000, actual=550_000) {
  const p = createMinuteProject(id, '2026-03-02T08:00','UTC');
  p.id=id; p.lineage='line-'+id; p.modelVersion=4;
  const plan=p.professionalPlan!;
  plan.tasks=[emptyMinuteTask('a','Tarea',240)];
  const m=newManagement(start+120,currency); p.management=m;
  m.budgets=[{taskId:'a',fixed:null,total:budget,source:'fixture'}];
  const base=captureEconomicBaseline(plan,m,scheduleProfessional(plan),'base','Base sintética',stamp);
  m.baselines=[base]; m.activeBaselineId=base.id;
  m.execution=[{...entry('progress'),kind:'progress',physical,state:'active',actualStart:start,actualFinish:null},
    {...entry('cost'),kind:'cost',amount:actual,commitmentId:null,resourceId:null,costType:'work'}];
  return p;
}
const common={name:'Contenedor',description:'',owner:'',priority:50,levelingPriority:50,operationalStatus:'active' as const,archived:false,sortOrder:0,tags:[],deadline:null,createdAt:stamp,updatedAt:stamp,revision:1};
const pf:PortfolioRecord={...common,id:'pf',currency:null};
const pg:ProgramRecord={...common,id:'pg',portfolioId:'pf',parentProgramId:null};
const child:ProgramRecord={...common,id:'child',portfolioId:'pf',parentProgramId:'pg'};
function membership(id:string, programId:string):PortfolioMembershipRecord {
  return {id:'m-'+id,projectId:id,projectLineage:'line-'+id,portfolioId:'pf',programId,sortOrder:0,organizationalPriority:50,levelingPriority:50,operationalStatus:null,planningStatus:'planned',economicStatus:'unknown',deadline:null,notes:'',linkedAt:stamp,updatedAt:stamp};
}
const rate: PortfolioFxRate = {id:'fx',fromCurrency:'JPY',toCurrency:'EUR',rateNumerator:'1',rateDenominator:'100',effectiveAt:'2026-03-02',createdAt:stamp,source:'Caso sintético',authorizedBy:'Revisor de prueba',notes:''};

test('CHR-206-E · BigInt rechaza números inseguros y convierte divisas sin perder minor units',()=>{
  const c=aggregatePortfolioByCurrency([{currency:'EUR',amountMinor:Number.MAX_SAFE_INTEGER+1},{currency:'EUR',amountMinor:'9007199254740993123'}])[0];
  assert.equal(c.totalMinor,'9007199254740993123'); assert.equal(c.unknownCount,1);
  assert.equal(convertMinorExact(100n,'JPY','EUR',[rate],asOfIso)?.amountMinor,100n);
  assert.equal(convertMinorExact(1000n,'KWD','EUR',[{...rate,fromCurrency:'KWD',rateNumerator:'3',rateDenominator:'1'}],asOfIso)?.amountMinor,300n);
  assert.equal(convertMinorExact(100n,'EUR','JPY',[rate],asOfIso),null);
  assert.equal(roundDivBigInt(-5n,2n),-3n);
});

test('CHR-206-E · utiliza solo FX explícito válido vigente, con hora y procedencia',()=>{
  assert.equal(validPortfolioFxRate(rate),true);
  const invalid=[{...rate,rateDenominator:'0'},{...rate,rateNumerator:'NaN'},{...rate,authorizedBy:''},{...rate,effectiveAt:'2026-02-30'}];
  for(const f of invalid) { assert.equal(validPortfolioFxRate(f),false); assert.equal(convertMinorExact(100n,'JPY','EUR',[f],asOfIso),null); }
  const future={...rate,id:'future',effectiveAt:'2026-03-02T14:00:00Z',rateNumerator:'2'};
  assert.equal(pickFxRate('JPY','EUR',[future,rate],asOfIso)?.id,'fx');
  assert.equal(pickFxRate('JPY','EUR',[future,rate],'2026-03-02T15:00:00Z')?.id,'future');
  assert.throws(()=>computePortfolioEconomics([],[],[],[],{asOfIso:'2026-02-30'}),/Fecha de corte/);
});

test('CHR-206-E · desempate FX determinista con instantes de zona equivalentes y orden inverso',()=>{
  const a: PortfolioFxRate = {...rate,id:'a',fromCurrency:'USD',toCurrency:'EUR',rateNumerator:'1',rateDenominator:'1',effectiveAt:'2026-03-01',createdAt:'2026-03-01T01:00:00+01:00'};
  const b: PortfolioFxRate = {...a,id:'b',rateNumerator:'2',createdAt:'2026-03-01T00:00:00Z'};
  for (const order of [[a,b],[b,a]]) {
    assert.equal(pickFxRate('USD','EUR',order,asOfIso)?.id,'a');
    assert.equal(convertMinorExact(100n,'USD','EUR',order,asOfIso)?.amountMinor,100n);
  }
  const later={...b,createdAt:'2026-03-01T00:00:00.001Z'};
  assert.equal(pickFxRate('USD','EUR',[later,a],asOfIso)?.id,'b');
});

test('CHR-206-E · consolida EVM por componentes y divisa, excluye simulación y roll-up sin duplicar',()=>{
  const a=project('a','EUR'); const b=project('b','EUR',2_000_000,5000,500_000); const sim=project('sim','EUR'); sim.category='simulation';
  const usd=project('usd','USD'); const without=project('without','EUR'); without.management!.activeBaselineId=null;
  const r=computePortfolioEconomics([a,b,sim,usd,without],[membership('a','pg'),membership('b','child'),membership('sim','child')],[pf],[pg,child],{asOfIso});
  const eur=r.byCurrency.find(x=>x.currency==='EUR')!;
  assert.equal(eur.evmCoveredProjects,2); assert.equal(eur.evmIncompleteProjects,1); assert.equal(eur.evMinor,'1400000');
  assert.equal(eur.acMinor,'1050000'); assert.equal(eur.pvMinor,'1500000'); assert.equal(eur.cpi,1.333333); assert.equal(eur.spi,.933333);
  assert.equal(r.simulatedProjects.length,1); assert.equal(r.byCurrency.length,2);
  assert.deepEqual(r.byProgram.find(p=>p.scopeId==='pg')!.projectIds,['a','b']);
  const scoped=computePortfolioEconomics([a,b,sim,usd,without],[membership('a','pg'),membership('b','child'),membership('sim','child')],[pf],[pg,child],{asOfIso,scopeKind:'program',scopeId:'pg'});
  assert.deepEqual(scoped.projects.map(x=>x.projectId),['a','b']);
  assert.equal(scoped.byCurrency[0].projectCount,2);
});

test('CHR-206-E · linaje obsoleto no suma a una cartera equivocada ni se pierde del total',()=>{
  const a=project('a','EUR'); const stale={...membership('a','pg'),projectLineage:'other'};
  const r=computePortfolioEconomics([a],[stale],[pf],[pg],{asOfIso});
  assert.equal(r.byPortfolio.find(x=>x.scopeId==='pf')!.byCurrency.length,0);
  assert.equal(r.byCurrency[0].projectCount,1);
  assert.match(r.warnings.join(' '),/linaje/);
});

test('CHR-206-E · cashflow mensual y semanal usa fronteras UTC reales y conserva céntimos',()=>{
  const a=project('a','EUR');
  const e=a.management!.baselines[0].entries[0];
  const reset=(s:string,t:string)=>{e.start=Date.parse(s)/60_000;e.end=Date.parse(t)/60_000;e.budget=1001;e.segments=[{start:e.start,end:e.end}];};
  reset('2026-01-31T23:00:00Z','2026-02-01T01:00:00Z');
  const m=computePortfolioEconomics([a],[],[],[],{asOfIso,bucket:'month'});
  assert.deepEqual(m.cashflow.filter(p=>p.plannedMinor!=='0').map(p=>[p.period,p.plannedMinor]),[['2026-01','501'],['2026-02','500']]);
  reset('2026-03-01T23:00:00Z','2026-03-02T01:00:00Z');
  const w=computePortfolioEconomics([a],[],[],[],{asOfIso,bucket:'week'});
  assert.deepEqual(w.cashflow.filter(p=>p.plannedMinor!=='0').map(p=>[p.period,p.plannedMinor]),[['2026-W09','501'],['2026-W10','500']]);
});

test('CHR-206-E · export datos reales, grupos, flujo y simulados sin fórmulas activas',()=>{
  const a=project('a','EUR'); a.name='=1+1'; const j=project('j','JPY');
  const result=computePortfolioEconomics([a,j],[membership('a','pg')],[pf],[pg],{asOfIso,targetCurrency:'EUR',fxRates:[rate]});
  assert.equal(result.converted?.complete,true);
  const partial=computePortfolioEconomics([a,j],[],[],[],{asOfIso,targetCurrency:'EUR'});
  assert.equal(partial.converted?.complete,false); assert.deepEqual(partial.converted?.unconvertedCurrencies,['JPY']);
  const csv=exportPortfolioEconomicsCsv(result,[rate]);
  assert.match(csv,/Carteras/); assert.match(csv,/Flujo_Temporal/); assert.match(csv,/'=1\+1/);
  const files=unzipSync(exportPortfolioEconomicsXlsx(result,[rate]));
  const workbook=strFromU8(files['xl/workbook.xml']);
  assert.match(workbook,/Carteras/); assert.match(workbook,/Conversion_FX/);
  const xml=Object.entries(files).filter(([k])=>k.startsWith('xl/worksheets/')).map(([,v])=>strFromU8(v)).join('');
  assert.ok(!/<f(?:\s|>)/.test(xml)); assert.match(xml,/=1\+1/); assert.match(xml,/-1500\.00/);
});

