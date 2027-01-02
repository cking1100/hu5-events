import test from "node:test";
import assert from "node:assert/strict";
import { generateCalendarFile } from "../scrape-hull-venues.js";

test("calendar export preserves UTC instants and event UIDs", () => {
  const calendar = generateCalendarFile([
    { title: "Winter", venue: "Hull", _id: "winter-id", start: "2027-01-15T19:30:00.000Z" },
    { title: "Summer", venue: "Hull", start: "2027-07-15T19:30:00+01:00", end: "2027-07-15T22:00:00+01:00" },
    { title: "Clock change", venue: "Hull", start: "2027-10-31T01:30:00.000Z" },
  ]);
  const fields = calendar.match(/^(?:UID|DTSTART|DTEND):[^\r\n]+/gm);
  assert.deepEqual(fields, [
    "UID:winter-id", "DTSTART:20270115T193000Z", "DTEND:20270115T213000Z",
    `UID:Summer-${Date.parse("2027-07-15T18:30:00Z") / 1000}`, "DTSTART:20270715T183000Z", "DTEND:20270715T210000Z",
    `UID:Clock change-${Date.parse("2027-10-31T01:30:00Z") / 1000}`, "DTSTART:20271031T013000Z", "DTEND:20271031T033000Z",
  ]);
});
