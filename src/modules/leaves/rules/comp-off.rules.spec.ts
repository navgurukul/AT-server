import { strict as assert } from "node:assert";
import { test } from "node:test";

import { getCompOffDuration, getCompOffExpiryAt } from "./comp-off.rules";

const expiryDay = (workDate: string) =>
  getCompOffExpiryAt(workDate).toISOString();

test("work in 2026 keeps the 3-hour half day", () => {
  assert.equal(getCompOffDuration("2026-12-31", 2.99), null);
  assert.equal(getCompOffDuration("2026-12-31", 3), "half_day");
  assert.equal(getCompOffDuration("2026-12-31", 5.99), "half_day");
  assert.equal(getCompOffDuration("2026-12-31", 6), "full_day");
});

test("work from 1 January 2027 needs 4.5 hours for a half day", () => {
  assert.equal(getCompOffDuration("2027-01-01", 3), null);
  assert.equal(getCompOffDuration("2027-01-01", 4.49), null);
  assert.equal(getCompOffDuration("2027-01-01", 4.5), "half_day");
  assert.equal(getCompOffDuration("2027-01-01", 5.99), "half_day");
  assert.equal(getCompOffDuration("2027-01-01", 6), "full_day");
});

test("2026 comp-offs keep their 30 and 60 days", () => {
  assert.equal(expiryDay("2026-10-31"), "2026-11-30T23:59:59.999Z");
  assert.equal(expiryDay("2026-11-01"), "2026-12-31T23:59:59.999Z");
  assert.equal(expiryDay("2026-12-31"), "2027-03-01T23:59:59.999Z");
});

test("2027 comp-offs last three calendar months", () => {
  assert.equal(expiryDay("2027-01-01"), "2027-04-01T23:59:59.999Z");
  assert.equal(expiryDay("2027-01-31"), "2027-04-30T23:59:59.999Z");
  assert.equal(expiryDay("2027-11-30"), "2028-02-29T23:59:59.999Z");
  assert.equal(expiryDay("2027-12-25"), "2028-03-25T23:59:59.999Z");
});

test("a Date and a date string give the same answer", () => {
  const asDate = new Date("2027-01-03T18:45:00.000Z");
  assert.equal(getCompOffDuration(asDate, 4.5), "half_day");
  assert.equal(
    getCompOffExpiryAt(asDate).toISOString(),
    expiryDay("2027-01-03"),
  );
});

test("LEAVE_POLICY_2027_FROM starts the new rules earlier", () => {
  process.env.LEAVE_POLICY_2027_FROM = "2026-12-01";
  try {
    assert.equal(getCompOffDuration("2026-11-29", 3), "half_day");
    assert.equal(getCompOffDuration("2026-12-06", 3), null);
    assert.equal(expiryDay("2026-12-06"), "2027-03-06T23:59:59.999Z");
  } finally {
    delete process.env.LEAVE_POLICY_2027_FROM;
  }
});
