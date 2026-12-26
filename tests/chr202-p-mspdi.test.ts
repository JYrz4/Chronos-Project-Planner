import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { MAX_MINOR } from '../engine/management-types.js';
import { readMspdiMoney, writeMspdiMoney } from '../engine/mspdi-money.js';
import { exportMspdiXml, importMspdiProject, inspectMspdiXml } from '../engine/mspdi.js';
import { parseSafeXml } from '../engine/mspdi-xml.js';

const dir = 'tests/fixtures/projectlibre-manual/';
const fixture = (id: string) => readFileSync(dir + readdirSync(dir).find(f => f.startsWith(id) && f.endsWith('.xml')), 'utf8');
const options = { timeZone: 'UTC', confirmedTimeZone: true };
const read = (xml: string) => importMspdiProject(xml, options);
const exportXml = (id: string) => exportMspdiXml(read(fixture(id)).project).xml;

test('V01 · centésimas MSPDI independientes de precisión y tarifas', () => {
  for (const [currency, minor, xml] of [['EUR', 1234, '1234'], ['JPY', 1234, '123400'], ['KWD', 1234, '123.4']] as const) {
    for (const field of ['Cost', 'FixedCost', 'Baseline.Cost', 'ActualCost', 'RemainingCost', 'Assignment.Cost'] as const) {
      assert.equal(writeMspdiMoney(minor, currency, field), xml);
      for (const n of [minor, -minor, 0, MAX_MINOR, -MAX_MINOR]) {
        assert.equal(readMspdiMoney(writeMspdiMoney(n, currency, field), currency, field), n);
      }
    }
  }
  assert.equal(readMspdiMoney('1.005', 'EUR', 'StandardRate'), 101);
  assert.equal(readMspdiMoney('1.005', 'KWD', 'StandardRate'), 1005);
  assert.throws(() => readMspdiMoney('1', 'JPY', 'Cost'), /exactamente/);
  assert.throws(() => readMspdiMoney('100000000001', 'EUR', 'Cost'), /límite/);
  assert.throws(() => readMspdiMoney('1', 'ZZZ', 'Cost'), /Moneda/);
  assert.throws(() => writeMspdiMoney(NaN, 'EUR', 'Cost'));
});

test('V01 · XML anterior sin marca, selección explícita y previsualización decimal', () => {
  const old = fixture('05').replaceAll('60000</', '600</');
  assert.equal(read(old).project.management!.budgets[0]!.total, 600);
  const decimal = old.replaceAll('600</', '600.53</');
  assert.ok(inspectMspdiXml(decimal).warnings.some(w => w.includes('escala')));
  assert.throws(() => read(decimal), /escala/);
  const legacy = importMspdiProject(decimal, { ...options, costEncoding: 'chronos-legacy' });
  assert.equal(legacy.project.management!.budgets[0]!.total, 60053);
  assert.match(exportMspdiXml(legacy.project).xml, /<FixedCost>60053<\/FixedCost>/);
});

test('V01 · abono, resto, línea base, cero y desconocido', () => {
  const xml = exportMspdiXml(read(fixture('05').replace('35000</ActualCost>', '-15</ActualCost>')).project).xml;
  assert.ok(xml.includes('<ActualCost>-15</ActualCost>'));
  assert.ok(xml.includes('<RemainingCost>60015</RemainingCost>'));
  assert.ok(xml.includes('<ActualCost>0</ActualCost>'));
  assert.equal(read(xml).project.management!.baselines[0]!.entries[0]!.budget, 50000);
  assert.ok(!exportXml('01').includes('<ActualCost>'));
  assert.throws(() => read(fixture('05').replace('<FixedCost>60000', '<FixedCost>-1')), /negativos/);
});

const sentinel = '<Resource><UID>-65535</UID><Type>1</Type><IsNull>0</IsNull><MaxUnits>1</MaxUnits><AvailabilityPeriods/></Resource>';
const synthetic = '<Assignment><UID>1</UID><TaskUID>1</TaskUID><ResourceUID>-65535</ResourceUID><PercentWorkComplete>50</PercentWorkComplete><ActualWork>PT4H0M0S</ActualWork><HasFixedRateUnits>1</HasFixedRateUnits><FixedMaterial>0</FixedMaterial><RemainingWork>PT4H0M0S</RemainingWork><Units>1</Units><Work>PT8H0M0S</Work></Assignment>';
const withResource = (r: string, a = '') => fixture('05').replace('</Project>', `<Resources>${r}</Resources><Assignments>${a}</Assignments></Project>`);

test('V02 · centinela de ProjectLibre y trabajo sin personal de MPXJ', () => {
  for (const r of [sentinel, '']) {
    const p = read(withResource(r, synthetic)).project;
    assert.equal(p.professionalPlan!.resources.length, 0);
    assert.equal(p.professionalPlan!.tasks[0]!.assignments.length, 0);
    assert.ok(p.management!.execution.some(e => e.kind === 'remaining' && e.work === 240));
  }
  for (const bad of ['<Name>Ana</Name>', '<StandardRate>1</StandardRate>', '<CalendarUID>1</CalendarUID>', '<UID>7</UID>']) {
    assert.throws(() => read(withResource(sentinel.replace('</Resource>', bad + '</Resource>'))));
  }
  const dates = '<Start>2026-11-02T08:00:00</Start><Finish>2026-11-02T17:00:00</Finish>';
  const dated = withResource(sentinel, synthetic.replace('<Units>', dates + '<Units>')).replace('<Duration>', dates + '<Duration>');
  assert.equal(read(dated).project.professionalPlan!.resources.length, 0);
  assert.throws(() => read(dated.replace('2026-11-02T17:00:00', '2026-11-02T18:00:00')), /centinela/);
  for (const bad of [synthetic.replace('PT8H', 'PT9H'), synthetic.replace('TaskUID>1', 'TaskUID>99'),
    synthetic.replace('-65535', '-2'), synthetic + synthetic, synthetic.replace('<Units>1', '<Units>0.5')]) {
    assert.throws(() => read(withResource(sentinel, bad)), /ResourceUID|centinela/);
  }
});

test('V03 · calendario privado por recurso de trabajo, sin duplicar la base', () => {
  const initial = read(fixture('04'));
  const xml = exportMspdiXml(initial.project).xml;
  assert.equal(xml.match(/<BaseCalendarUID>1</g)?.length, 2);
  assert.equal(xml.match(/<WeekDays>/g)?.length, 1);
  const result = read(xml);
  const plan = result.project.professionalPlan!;
  assert.equal(result.schedule.finish, initial.schedule.finish);
  assert.deepEqual(plan.calendars, initial.project.professionalPlan!.calendars);
  assert.deepEqual(plan.resources[0]!.availability, initial.project.professionalPlan!.resources[0]!.availability);
  assert.equal(exportMspdiXml(result.project).xml.match(/<Calendar>/g)?.length, 3);
});

test('V03 · noche excepcional y día siguiente sin perder la jornada partida', () => {
  const p = read(fixture('02')).project;
  const cal = p.professionalPlan!.calendars[0]!;
  cal.exceptions[0]!.shifts = [{ start: 1320, end: 1560 }];
  const converted = read(exportMspdiXml(p).xml).project.professionalPlan!.calendars[0]!;
  assert.deepEqual(converted.exceptions.find(e => e.date === '2026-11-05')!.shifts,
    [{ start: 0, end: 120 }, ...cal.week[4]!]);
});

test('V04 · secuencia de Project en los seis casos y en el exportador', () => {
  const order = 'SaveVersion Name CreationDate LastSaved ScheduleFromStart StartDate FinishDate CurrencyDigits CurrencyCode CalendarUID MinutesPerDay MinutesPerWeek DaysPerMonth StatusDate Calendars Tasks Resources Assignments'.split(' ');
  for (const id of ['01', '02', '03', '04', '05', '06']) {
    for (const xml of [fixture(id), exportXml(id)]) {
      const tags = parseSafeXml(xml).children.map(c => c.localName);
      assert.deepEqual(tags, order.filter(t => tags.includes(t)));
      assert.ok(tags.includes('CurrencyDigits'));
    }
  }
});

test('V03 · conserva UID no consecutivo, la herencia y las excepciones propias', () => {
  const xml = fixture('06').replace('<CalendarUID>1', '<CalendarUID>73')
    .replace('<UID>1', '<UID>73').replace('<BaseCalendarUID>1</BaseCalendarUID>',
      '<BaseCalendarUID>73</BaseCalendarUID><WeekDays><WeekDay><DayType>6</DayType><DayWorking>0</DayWorking></WeekDay></WeekDays>');
  const p = read(xml).project;
  assert.equal(p.professionalPlan!.calendars[1]!.week[5]!.length, 0);
  assert.equal(p.professionalPlan!.calendars[1]!.week[1]!.length, 2);
  const out = exportMspdiXml(p).xml;
  assert.ok(out.includes('<CalendarUID>73</CalendarUID>'));
  const again = read(out).project.professionalPlan!;
  assert.deepEqual(again.calendars, p.professionalPlan!.calendars);
  assert.equal(again.resources[0]!.calendarId, 'mspdi-cal-2');
});

test('V01 · tabla temporal prevalece sobre tarifa actual reescrita por MPXJ', () => {
  const xml = fixture('06').replace('<StandardRate>50', '<StandardRate>65');
  const p = read(xml).project;
  assert.equal(p.professionalPlan!.resources[0]!.rate, 50);
  assert.deepEqual(p.management!.rates.map(r => r.amount), [5000, 6500]);
});

test('V01 · expansión binaria exacta de ProjectLibre y cero omitido por MPXJ', () => {
  const kwd = '123.400000000000005684341886080801486968994140625';
  assert.equal(readMspdiMoney(kwd, 'KWD', 'Cost'), 1234);
  assert.throws(() => readMspdiMoney(kwd + '1', 'KWD', 'Cost'), /exactamente/);
  const external = fixture('05').replace('<ActualCost>0</ActualCost>', '');
  const costs = (xml: string) => read(xml).project.management!.execution.filter(e => e.kind === 'cost').map(e => e.amount);
  assert.deepEqual(costs(external), [35000, 0]);
  assert.deepEqual(costs(external.replace('<RemainingCost>50000</RemainingCost>', '')), [35000]);
});

test('V01 · frontera inclusiva repetida por los escritores de ProjectLibre', () => {
  const xml = fixture('06');
  const external = xml.replace('RatesFrom>2026-11-02T08:00:00', 'RatesFrom>1984-01-01T00:00:00')
    .replace('RatesFrom>2026-11-04T00:00:00', 'RatesFrom>2026-11-03T23:59:00');
  const result = read(external);
  assert.ok(result.warnings.some(w => w.includes('1984')));
  assert.equal(result.project.management!.rates[1]!.from, read(xml).project.management!.rates[1]!.from);
  assert.ok(result.project.management!.rates[0]!.from < result.project.professionalPlan!.start);
});
