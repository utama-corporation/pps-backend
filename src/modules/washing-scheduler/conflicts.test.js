const assert = require("node:assert/strict");
const test = require("node:test");
const { conflictIds } = require("./conflicts");

const published = { id: 1, machineId: 7, start: 420, end: 540 };
const draft = { id: 2, machineId: 7, start: 480, end: 660 };

test("overlapping schedules on the same machine block publication", () => {
  assert.deepEqual(conflictIds([published, draft]), [1, 2]);
});

test("moving the draft to the end of the previous slot clears the conflict", () => {
  assert.deepEqual(conflictIds([published, { ...draft, start: 540, end: 720 }]), []);
});

test("two machines can run at the same time", () => {
  assert.deepEqual(conflictIds([published, { ...draft, machineId: 8 }]), []);
});

test("a slot contained inside another slot also conflicts", () => {
  assert.deepEqual(conflictIds([published, { ...draft, start: 430, end: 440 }]), [1, 2]);
});
