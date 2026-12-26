import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { exportMspdiXml, importMspdiProject } from '../dist-server/engine/mspdi.js';

// Run from the isolated Java lab after building Chronos. No application profile.
const dir = new URL('../tests/fixtures/projectlibre-manual/', import.meta.url);
const fixture = id => readFileSync(new URL(readdirSync(dir).find(f => f.startsWith(id) && f.endsWith('.xml')), dir), 'utf8');
const read = xml => importMspdiProject(xml, { timeZone: 'UTC', confirmedTimeZone: true });
const full = fixture('05')
  .replace(/<Calendars>.*?<\/Calendars>/s, fixture('02').match(/<Calendars>.*?<\/Calendars>/s)[0]
    .replace('</Calendars>', fixture('06').match(/<Calendar>\s*<UID>2.*?<\/Calendar>/s)[0] + '</Calendars>'))
  .replace('</Project>', fixture('06').slice(fixture('06').indexOf('<Resources>')));
const source = [1, 2, 3, 4, 5, 6].map(n => fixture('0' + n)).concat(full);
if (!process.argv[2]) {
  const write = (name, project) => writeFileSync(name, exportMspdiXml(project, { nowIso: '2026-11-02T12:30:00Z' }).xml, { flag: 'wx' });
  for (const [i, xml] of source.slice(0, 6).entries()) write(`0${i + 1}-chronos.xml`, read(xml).project);
  write('07-full.xml', read(full).project);
  for (const [currency, minor] of [['JPY', 1234], ['KWD', 1234], ['EUR', 1234]]) {
    const p = read(fixture('05')).project;
    p.management.currency = currency;
    p.management.baselines = [];
    p.management.activeBaselineId = null;
    p.management.budgets[0].total = p.management.budgets[0].fixed = minor;
    p.management.execution.find(e => e.kind === 'cost').amount = -minor;
    write('08-' + currency + '.xml', p);
  }
} else {
  const outputs = readdirSync(process.argv[2]);
  for (const currency of ['EUR', 'JPY', 'KWD']) {
    const file = outputs.find(f => f.endsWith('08-' + currency + '.xml'));
    assert.ok(file, currency);
    const { management } = read(readFileSync(join(process.argv[2], file), 'utf8')).project;
    assert.equal(management.currency, currency);
    assert.equal(management.budgets[0].total, 1234);
    assert.equal(management.execution.find(e => e.kind === 'cost').amount, -1234);
    console.log('OK', file);
  }
  const files = outputs.filter(f => /^(pl|mp)-0[1-7].*\.xml$/.test(f)).sort();
  assert.equal(files.length, 7);
  for (const [i, file] of files.entries()) {
    const before = read(source[i]);
    const after = read(readFileSync(join(process.argv[2], file), 'utf8'));
    if (after.project.management.rates[0]?.from !== before.project.management.rates[0]?.from) {
      console.log('First rate date changed', file, before.project.management.rates[0]?.from, after.project.management.rates[0]?.from);
    }
    const snapshot = ({ project: { professionalPlan: p, management: m }, schedule }) => ({
      tasks: p.tasks.map(t => [t.title, t.duration, t.assignments.map(a => a.amount)]),
      links: p.dependencies.map(d => [d.predecessorId, d.successorId, d.type, d.lag, d.basis]),
      resources: p.resources.map(r => [r.name, r.rate, r.availability]),
      calendar: p.calendars.map(c => [c.name, c.week, c.exceptions.map(e => [e.date, e.shifts])]),
      finish: schedule.finish,
      rates: m.rates.map(r => [Math.max(p.start, r.from), r.amount]),
      budgets: m.budgets.map(b => [b.total, b.fixed]),
      actual: m.execution.filter(e => e.kind === 'cost').map(e => e.amount),
      baseline: m.baselines.flatMap(b => b.entries.map(e => e.budget)),
    });
    const expected = snapshot(before);
    // In the manual inputs these are computed, not explicit. Chronos emits
    // them as Cost. Assert independent amounts on the generated path.
    if (file.endsWith('-chronos.xml') && (i === 3 || i === 5)) {
      assert.deepEqual(expected.budgets, []);
      const total = i === 3 ? (4 * 40 + 20 * 15) : (8 * 65);
      expected.budgets = [[total * 100, null]];
    }
    try { assert.deepEqual(snapshot(after), expected); console.log('OK', file); }
    catch (error) { console.error(file, error.message); process.exitCode = 1; }
  }
}
