import assert from "node:assert/strict";
import test from "node:test";

import { WEEKDAY_SHORT, dayKeyToDMY, dmyToDayKey, formatClock12, formatISTDateTimeDMY, formatISTDayDMY, formatISTSheetDMY, isDayKey } from "../../src/lib/format-time";

test("dates read dd/mm/yyyy and times are IST whatever the machine's zone", () => {
  // 20:00 UTC is 01:30 the next day in IST.
  assert.equal(formatISTDayDMY("2026-10-17T20:00:00Z"), "18/10/2026");
  assert.equal(formatISTDateTimeDMY("2026-10-17T11:00:00Z"), "17/10/2026, 4:30 pm IST");
  assert.equal(formatISTDateTimeDMY("2026-10-17T20:00:00Z"), "18/10/2026, 1:30 am IST");
  assert.equal(formatISTDayDMY("not a date"), "—");
});

test("day keys convert both ways and impossible dates are refused", () => {
  assert.equal(dayKeyToDMY("2026-10-05"), "05/10/2026");
  assert.equal(dmyToDayKey("05/10/2026"), "2026-10-05");
  assert.equal(dmyToDayKey(" 29/02/2028 "), "2028-02-29");
  assert.equal(dmyToDayKey("29/02/2027"), null);
  assert.equal(dmyToDayKey("31/04/2026"), null);
  assert.equal(dmyToDayKey("10/2026"), null);
  assert.equal(dmyToDayKey("2026-10-05"), null);
});

test("real day keys, weekday names and 12-hour clock times", () => {
  assert.equal(isDayKey("2028-02-29"), true);
  assert.equal(isDayKey("2027-02-29"), false);
  assert.equal(isDayKey("2026-13-01"), false);
  assert.equal(WEEKDAY_SHORT[0], "Sun");
  assert.equal(formatClock12("18:00"), "6:00 pm");
  assert.equal(formatClock12("00:05"), "12:05 am");
  assert.equal(formatClock12("12:30"), "12:30 pm");
});

test("spreadsheet cells: IST, 24-hour, dd/mm/yyyy, blank when missing", () => {
  // The CBT export showed 06:00 / 09:01 (UTC) for an 11:30 IST start.
  assert.equal(formatISTSheetDMY("2026-11-22T06:00:00Z"), "22/11/2026 11:30");
  assert.equal(formatISTSheetDMY(new Date("2026-11-22T09:01:00Z")), "22/11/2026 14:31");
  assert.equal(formatISTSheetDMY("2026-11-22T20:15:00Z"), "23/11/2026 01:45");
  assert.equal(formatISTSheetDMY("2026-11-22T18:30:00Z"), "23/11/2026 00:00");
  assert.equal(formatISTSheetDMY(null), "");
  assert.equal(formatISTSheetDMY(undefined), "");
  assert.equal(formatISTSheetDMY("not a date"), "");
});
