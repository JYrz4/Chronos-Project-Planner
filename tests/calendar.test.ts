import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  addWorkingDays,
  dateToWorkIndex,
  formatIsoDate,
  isWorkingDay,
  parseIsoDate,
  workIndexToDate,
  workingDaysBetween,
} from '../engine/calendar.js';
import type { WorkCalendar } from '../engine/types.js';

const cal: WorkCalendar = {
  workingDays: [1, 2, 3, 4, 5],
  holidays: [
    { date: '2026-12-08', name: 'Festivo' },
    { date: '2026-12-25', name: 'Navidad' },
    { date: '2027-01-01', name: 'Año Nuevo' },
  ],
  hoursPerDay: 8,
};

describe('working calendar engine', () => {
  it('skips weekends and configured holidays accurately across month/year boundaries', () => {
    // 2026-12-04 is Friday; 5=Sat, 6=Sun, 7=Mon, 8=Tue(holiday), 9=Wed
    const fri = parseIsoDate('2026-12-04');
    assert.equal(isWorkingDay(fri, cal), true);
    assert.equal(isWorkingDay(parseIsoDate('2026-12-05'), cal), false);
    assert.equal(isWorkingDay(parseIsoDate('2026-12-08'), cal), false);

    // +2 working days from Friday Dec 4 => Mon Dec 7 (1), skips Tue Dec 8 holiday => Wed Dec 9 (2)
    assert.equal(formatIsoDate(addWorkingDays(fri, 2, cal)), '2026-12-09');

    // Across New Year: Dec 31 (Thu) + 1 working day => skips Jan 1 (Fri holiday), Jan 2 (Sat), Jan 3 (Sun) => Jan 4 (Mon)
    assert.equal(formatIsoDate(addWorkingDays(parseIsoDate('2026-12-31'), 1, cal)), '2027-01-04');
  });

  it('converts between ISO dates and working-day indices round-trip', () => {
    const start = '2026-12-07';
    const idx = dateToWorkIndex('2026-12-10', start, cal);
    // Dec 7 (0), Dec 8 (holiday skipped), Dec 9 (1), Dec 10 (2)
    assert.equal(idx, 2);
    assert.equal(workIndexToDate(idx, start, cal), '2026-12-10');
    assert.equal(workingDaysBetween('2026-12-07', '2026-12-10', cal), 3);
  });
});
