import {sample} from './bench-chr204a.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline, calculatePlanCosts } from '../dist-server/engine/management-economics.js';
import { exportMspdiXml } from '../dist-server/engine/mspdi.js';

const output=process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);
const passed=[], errors=[], apps=[];
async function open(name) {
  const app=createChronosApp({dbPath:path.join(output,name,'test.sqlite'),backupDir:path.join(output,name,'copies')});
  apps.push(app);
  app.server.listen(0,'127.0.0.1');
  await once(app.server,'listening');
  return [app.db,'http://127.0.0.1:'+app.server.address().port];
}
const browser=await chromium.launch({executablePath:process.env.CHRONOS_E2E_BROWSER,headless:true,
  args:['--disable-gpu','--disable-background-networking','--disable-sync','--no-first-run']});
let page;
async function tab(url) {
  page=await browser.newPage({viewport:{width:1366,height:850}});
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>new URL(route.request().url()).origin===url?route.continue():route.abort());
}
const click=name=>page.getByRole('button',{name,exact:true}).click();
const input=name=>page.getByLabel(name,{exact:true});
const saved=()=>page.locator('#save-status-indicator[data-state="saved"]').waitFor();
const shot=name=>page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
const date=s=>Date.parse('2026-11-'+s+':00Z')/60000;
try {
  const [db,url]=await open('first');
  await tab(url);
  await page.goto(url+'/plan?nuevo=1');
  await input('Nombre del proyecto').fill('Montaje inverso');
  await page.getByRole('combobox',{name:'Programar desde'}).selectOption('backward');
  await input('Fin objetivo').fill('2026-11-06T17:00');
  await input('Zona horaria').fill('UTC');
  await click('Crear plan por horas');
  await page.getByRole('heading',{name:'Montaje inverso'}).waitFor();
  await click('Profesional');
  await saved();
  const id=db.listProjects().find(p=>p.name==='Montaje inverso').id;
  const plan=()=>db.getProject(id).professionalPlan;
  assert.equal(plan().backward.finishBy,date('06T17:00'));
  for(const name of ['Fabricar','Revisar']){
    await input('Nueva tarea').fill(name);
    await page.locator('input[name=length]').fill('2');
    await click('Añadir tarea');
    await page.getByRole('button',{name:'Seleccionar '+name,exact:true}).waitFor();
    await saved();
  }
  const a=plan().tasks[0].id;
  await input('Predecesora').selectOption(a);
  await input('Desfase').fill('25%');
  await click('Añadir enlace');
  await saved();
  assert.equal(plan().dependencies[0].lag,30);
  assert.equal(scheduleProfessional(plan()).byTask.get(a).start,date('06T11:30'));
  passed.push('Creación inversa, tareas y dependencia FS +30');
  await page.locator('.direction-panel summary').click();
  await input('Fin objetivo').fill('2026-11-05T17:00');
  await click('Previsualizar dirección');
  await page.getByText(/Plan viable · 2/).waitFor();
  await shot('preview');
  await click('Cancelar cambio');
  assert.equal(plan().backward.finishBy,date('06T17:00'));
  await input('Inicio de referencia').fill('2026-11-05T16:00');
  await page.locator('[name=release]').check();
  await click('Previsualizar dirección');
  await page.getByText(/Cambio bloqueado/).waitFor();
  assert.ok(await page.getByRole('button',{name:'Confirmar dirección'}).isDisabled());
  await shot('blocked');
  await page.locator('[name=release]').uncheck();
  await click('Previsualizar dirección');
  await click('Confirmar dirección');
  await saved();
  assert.equal(plan().backward.finishBy,date('05T17:00'));
  await click('↶ Deshacer');
  await saved();
  assert.equal(plan().backward.finishBy,date('06T17:00'));
  await click('↷ Rehacer');
  await saved();
  assert.equal(scheduleProfessional(plan()).start,date('05T11:30'));
  passed.push('Cancelar, impedir objetivo imposible, cambiar, deshacer y rehacer');
  const [download]=await Promise.all([page.waitForEvent('download'),click('Exportar JSON')]);
  const json=path.join(output,'test.json');
  await download.saveAs(json);
  assert.deepEqual(JSON.parse(fs.readFileSync(json)).project.professionalPlan,plan());
  fs.writeFileSync(path.join(output,'10-inverse.xml'),exportMspdiXml(db.getProject(id)).xml);
  await page.close();
  const [other,otherUrl]=await open('second');
  await tab(otherUrl);
  await page.goto(otherUrl+'/importar');
  await page.locator('input[type=file]').setInputFiles(json);
  await click('Confirmar apertura');
  await page.getByRole('heading',{name:'Montaje inverso'}).waitFor();
  const restored=other.getProject(other.listProjects()[0].id);
  assert.deepEqual(restored.professionalPlan,plan());
  await page.close();
  passed.push('JSON restaurado en otra base SQLite');
  const project=createMinuteProject('Costes y control','2026-11-02T08:00','UTC');
  const p=project.professionalPlan;
  p.resources=[{id:'r',name:'Ana',kind:'person',calendarId:null,capacityPct:100,rate:20,unit:'',availability:[]}];
  p.tasks=[{...emptyMinuteTask('t','Trabajo',60),assignments:[{resourceId:'r',amount:100}]}];
  const m=newManagement(p.start,'EUR');
  m.rates=[{resourceId:'r',from:date('03T08:00'),amount:3000,source:'Prueba'}];
  m.baselines=[captureEconomicBaseline(p,m,scheduleProfessional(p),'base','Original',new Date().toISOString())];
  m.activeBaselineId='base';
  const original=db.insertProject({...project,modelVersion:4,management:m});
  await tab(url);
  await page.goto(url+'/plan');
  await page.getByLabel(/^Proyecto activo/).selectOption(original.id);
  await page.getByRole('heading',{name:project.name}).waitFor();
  await click('Profesional');
  await page.locator('.direction-panel summary').click();
  await page.getByRole('combobox',{name:'Programar desde'}).selectOption('backward');
  await input('Fin objetivo').fill('2026-11-04T17:00');
  await click('Previsualizar dirección');
  await page.getByText(/Coste previsto.*20.*30/).waitFor();
  await shot('economic-preview');
  await click('Confirmar dirección');
  await saved();
  await click('↶ Deshacer');
  await saved();
  assert.deepEqual(db.getProject(original.id).professionalPlan,original.professionalPlan);
  await click('↷ Rehacer');
  await saved();
  await page.reload();
  await page.getByText(/Desde el fin · objetivo/).waitFor();
  const updated=db.getProject(original.id);
  assert.deepEqual(updated.management,original.management);
  assert.equal(updated.management.baselines[0].entries[0].plannedCost,2000);
  assert.equal(calculatePlanCosts(updated.professionalPlan,m,scheduleProfessional(updated.professionalPlan))[0].plannedCost,3000);
  await shot('economic');
  passed.push('Conversión con base histórica, tarifa temporal y reapertura');
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  for(const n of [1000,5000]) for(const dense of [false,true]){
    const record=db.insertProject(sample(n,dense));
    await page.goto(url);
    await page.getByLabel(/^Proyecto activo/).selectOption(record.id);
    const begin=performance.now();
    await page.goto(url+'/plan');
    await page.getByRole('heading',{name:record.name,exact:true}).waitFor();
    await page.getByRole('button',{name:'Seleccionar Actividad 0',exact:true}).waitFor();
    const renderMs=+(performance.now()-begin).toFixed(2);
    const grid=page.getByLabel('Cronograma desplazable');
    const mounted=await grid.locator('.task-row').count();
    assert.ok(mounted<=30);
    await grid.evaluate(el=>{el.scrollTop=el.scrollHeight;});
    const last=input('Nombre de tarea: Actividad '+(n-1));
    await last.waitFor();
    const edit = await last.evaluate((input) => {
      const start = performance.now();
      const status = document.querySelector('#save-status-indicator');
      const persistence = new Promise((resolve, reject) => {
        let started = false;
        const observer = new MutationObserver(() => {
          if (status.dataset.state === 'saving') started = true;
          if (started && status.dataset.state === 'saved') {
            observer.disconnect();
            clearTimeout(timer);
            resolve(+(performance.now() - start).toFixed(2));
          }
        });
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error('El guardado no se confirmó.')); }, 20_000);
        observer.observe(status, { attributes: true, attributeFilter: ['data-state'] });
      });
      input.value += ' verificada';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const handlerMs = +(performance.now() - start).toFixed(2);
      const visual = new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() =>
        resolve(+(performance.now() - start).toFixed(2)))));
      return Promise.all([visual, persistence]).then(([twoFramesMs, persistenceMs]) => ({ handlerMs, twoFramesMs, persistenceMs }));
    });
    await saved();
    const changed=db.getProject(record.id);
    assert.equal(changed.revision,2);
    assert.equal(changed.professionalPlan.tasks.at(-1).title,'Actividad '+(n-1)+' verificada');
    console.log(JSON.stringify({n,dense,renderMs,mounted,edit}));
  }
  passed.push('Edición CPU x4, cuatro tamaños y densidades');
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({passed,errors}));
} catch(e) {
  if(page&&!page.isClosed()) await shot('failed');
  console.error({passed,errors});
  throw e;
} finally {
  await browser.close();
  for(const app of apps){
    await new Promise(resolve=>app.server.close(resolve));
    app.backups?.stop();
    app.db.close();
  }
}
