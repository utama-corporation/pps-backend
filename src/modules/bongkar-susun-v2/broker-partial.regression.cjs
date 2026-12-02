// Run with node --test. Load the database stub before importing the module.
const assert = require("node:assert/strict");
const { test } = require("node:test");

let execute;
class Request {
  input() { return this; }
  async query(statement) { return { recordset: execute(statement) }; }
}
class Transaction {
  async begin() {}
  async rollback() { this.rolledBack = true; }
  async commit() { assert.fail("Partial input must never be committed"); }
}
const dbPath = require.resolve("../../core/config/db");
require.cache[dbPath] = {
  exports: {
    sql: { VarChar() {}, NVarChar() {}, Request, Transaction, ISOLATION_LEVEL: {} },
    poolPromise: Promise.resolve({ request: () => new Request() }),
  },
};
const service = require("./bongkar-susun-v2-service");
const { createBongkarSusunBroker } = require("./handlers/create-broker.handler");
const { getLabelInfoBroker } = require("./handlers/get-label-info-broker.handler");
const bg = "BG.0000007072";
const output = "D.0000021392";

test("historical detail returns original output weight after downstream partial use", async () => {
  execute = (statement) => {
    if (/FROM dbo\.BongkarSusun_h/.test(statement)) return [{ NoBongkarSusun: bg }];
    if (/FROM BongkarSusunOutputBroker bo/.test(statement)) {
      return [{ labelCode: output, category: "broker", noSak: 1, beratSak: 15, isPartial: true }];
    }
    return [];
  };
  const detail = await service.getDetail(bg);
  assert.equal(detail.header.NoBongkarSusun, bg);
  assert.equal(detail.outputs[0].labelCode, output);
  assert.deepEqual(detail.outputs[0].saks, [{ noSak: 1, berat: 15 }]);
});

test("scanning a Broker label with an available partial sack returns 409", async () => {
  execute = (statement) => statement.includes("FROM dbo.Broker_d")
    ? [{ NoSak: 1, Berat: 15, IsPartial: true }]
    : [{ labelCode: output }];
  await assert.rejects(getLabelInfoBroker(output), { statusCode: 409 });
});

test("saving rechecks partial status on the locked input rows before writing", async () => {
  execute = (statement) => {
    if (statement.includes("sp_set_session_context")) return [];
    assert.match(statement, /Broker_d d WITH \(UPDLOCK, HOLDLOCK\)/);
    assert.match(statement, /d\.DateUsage IS NULL/);
    assert.match(statement, /MAX\(CASE WHEN d\.IsPartial = 1 THEN 1 ELSE 0 END\) AS HasPartial/);
    return [{ NoBroker: output, IdJenisPlastik: 1, TotalBerat: 15, HasPartial: 1 }];
  };
  await assert.rejects(createBongkarSusunBroker({
    inputs: [output],
    outputs: [{ idJenis: 1, saks: [{ noSak: 1, berat: 15 }] }],
  }, { actorId: 1 }), { statusCode: 409 });
});
