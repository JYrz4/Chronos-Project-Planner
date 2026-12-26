// Real browser test of recovered CHR-206-E integration; all data is synthetic and isolated.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { unzipSync, strFromU8 } from 'fflate';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline } from '../dist-server/engine/management-economics.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { validateProjectPayload } from '../dist-server/engine/validation.js';
const output=process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);
assert.ok(fs.statSync(output).isDirectory());
const start=Date.UTC(2026,2,2,8)/60000;
const stamp='2026-03-02T10:00:00.000Z';
function fixture(id,name,currency,budget,actual,sim=false){
  const p=createMinuteProject(name,'2026-03-02T08:00','UTC');
  p.id=id;p.modelVersion=4;
  const plan=p.professionalPlan;
  plan.tasks=[emptyMinuteTask('a','Tarea',240)];
  const m=newManagement(start+120,currency);p.management=m;
  m.budgets=[{taskId:'a',fixed:null,total:budget,source:'Fixture sintético'}];
  const base=captureEconomicBaseline(plan,m,scheduleProfessional(plan),'base','Base sintética',stamp);
  m.baselines=[base];m.activeBaselineId='base';
  const e={taskId:'a',at:start+120,recordedAt:stamp,replaces:null,source:'Fixture'};
  m.execution=[{...e,id:'p',kind:'progress',physical:4000,state:'active',actualStart:start,actualFinish:null},
    {...e,id:'c',kind:'cost',amount:actual,commitmentId:null,resourceId:null,costType:'work'}];
  if(sim) p.category='simulation';
  const checked=validateProjectPayload(p);assert.ok(checked.ok,checked.errors?.join(' '));
  return checked.project;
}
const app=createChronosApp({dbPath:path.join(output,'synthetic-economics.sqlite'),backupDir:null});
app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
const origin='http://127.0.0.1:'+app.server.address().port;
const browser=await chromium.launch({executablePath:process.env.CHRONOS_E2E_BROWSER,headless:true,args:['--disable-gpu','--disable-background-networking','--disable-sync','--no-first-run']});
const page=await browser.newPage({viewport:{width:1366,height:768},acceptDownloads:true});
page.setDefaultTimeout(15000);const errors=[],passed=[];
page.on('pageerror',e=>errors.push(e.message));
try {
  const euro=app.db.insertProject(fixture('euro','Proyecto EUR sintético','EUR',1000000,550000));
  const usd=app.db.insertProject(fixture('usd','Proyecto USD sintético','USD',2000000,700000));
  app.db.insertProject(fixture('sim','Escenario sintético','EUR',9000000,9000000,true));
  const pf=app.db.portfolio.createPortfolio({name:'Cartera QA',currency:'EUR'});assert.ok(pf.ok);
  for(const p of [euro,usd]) assert.ok(app.db.portfolio.upsertMembership({projectId:p.id,portfolioId:pf.data.portfolio.id}).ok);
  const initial=JSON.stringify(app.db.listProjects(true).map(p=>({id:p.id,revision:p.revision,lineage:p.lineage,management:p.management})));
  await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  await page.goto(origin+'/cartera');
  await page.getByRole('heading',{name:'Carteras y programas'}).waitFor();
  await page.getByRole('tab',{name:'Economía',exact:true}).click();
  await page.getByRole('heading',{name:'Resumen por moneda'}).waitFor();
  await page.getByLabel('Fecha de corte (fin del día UTC)').fill('2026-03-02');
  await page.getByRole('button',{name:'Calcular informe',exact:true}).click();
  const summary=page.getByRole('table',{name:'Totales por moneda'});
  assert.equal(await summary.locator('tbody tr').count(),2);
  assert.match(await summary.innerText(),/EUR/);assert.match(await summary.innerText(),/USD/);
  assert.match(await page.locator('.pe-shell').innerText(),/Escenarios de simulación excluidos: 1/);
  passed.push('lectura económica y separación monedas/escenario');
  await page.getByText('Tipos de cambio explícitos (opcionales)').click();
  await page.getByLabel('De',{exact:true}).fill('USD');
  await page.getByLabel('A',{exact:true}).fill('EUR');
  await page.getByLabel('Numerador',{exact:true}).fill('9');
  await page.getByLabel('Denominador',{exact:true}).fill('10');
  await page.getByLabel('Vigente desde',{exact:true}).fill('2026-03-01');
  await page.getByLabel('Fuente / documento',{exact:true}).fill('Fixture de conversión');
  await page.getByLabel('Autorizado por (declarado)',{exact:true}).fill('QA sintético');
  await page.getByRole('button',{name:'Añadir tasa declarada'}).click();
  await page.getByLabel('Consolidado opcional (ISO)').fill('EUR');
  await page.getByRole('button',{name:'Calcular informe',exact:true}).click();
  await page.getByRole('heading',{name:/Consolidación declarada a EUR/}).waitFor();
  assert.match(await page.locator('.pe-shell').innerText(),/Tipos utilizados: 1/);
  passed.push('tasa manual, consolidación opcional, sin conversión implícita');
  for(const [text,kind] of [['CSV','csv'],['Excel','xlsx']]){
    const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:text,exact:true}).click()]);
    const file=path.join(output,'synthetic-report.'+kind);await download.saveAs(file);
    const bytes=fs.readFileSync(file);assert.ok(bytes.length>200);
    if(kind==='xlsx')assert.match(strFromU8(unzipSync(bytes)['xl/workbook.xml']),/Conversion_FX/);
    else assert.match(bytes.toString('utf8'),/Tipos_Cambio/);
  }
  passed.push('descarga real CSV y XLSX con contenido de informe');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'desktop overflow');
  await page.screenshot({path:path.join(output,'chr206e-economics-desktop.png'),fullPage:true,animations:'disabled'});
  await page.getByRole('button',{name:/Cartera QA/}).click();
  await page.getByRole('heading',{name:'Resumen por moneda'}).waitFor();
  await page.getByText('Escenarios de simulación excluidos: 0',{exact:true}).waitFor();
  assert.equal(JSON.stringify(app.db.listProjects(true).map(p=>({id:p.id,revision:p.revision,lineage:p.lineage,management:p.management}))),initial);
  passed.push('filtro jerárquico e informe sin mutación de proyectos');
  await page.setViewportSize({width:390,height:844});
  const layout = await page.evaluate(()=>({viewport:innerWidth, doc:document.documentElement.scrollWidth, overflow:[...document.querySelectorAll('body *')].filter(e=>!e.closest('.pe-scroll') && e.getBoundingClientRect().right>innerWidth+1).slice(0,20).map(e=>({tag:e.tagName,cls:e.className?.toString(),width:Math.round(e.getBoundingClientRect().width),right:Math.round(e.getBoundingClientRect().right)}))}));
  assert.ok(layout.doc<=layout.viewport+1,'mobile overflow '+JSON.stringify(layout));
  await page.screenshot({path:path.join(output,'chr206e-economics-mobile.png'),fullPage:true,animations:'disabled'});
  assert.deepEqual(errors,[]);
  passed.push('viewports 1366 y 390, sin errores JS');
  console.log(JSON.stringify({ok:true,passed},null,2));
}finally{
  await browser.close();app.server.closeAllConnections?.();await new Promise(r=>app.server.close(r));await app.levelingJobs.dispose();app.backups?.stop();app.db.close();
}

