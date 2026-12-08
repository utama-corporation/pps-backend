// routes.js meng-import attachPermissions -> get-user-permissions -> core/config/db.
// Tanpa mock ini, require() module tersebut membuka koneksi pool mssql sungguhan.
jest.mock("../../../core/config/db", () => ({
  sql: new Proxy(
    {},
    {
      get: () => jest.fn(() => "sql-type"),
    }
  ),
  poolPromise: Promise.resolve({}),
}));

const { draftIdentity, pullProductionNo } = require("../routes");

describe("draftIdentity (DELETE /drafts/:id)", () => {
  it("mengambil revision dari body bila ada", () => {
    const req = {
      params: { id: "12" },
      body: { revision: 3 },
      query: { revision: "9" },
    };
    expect(draftIdentity(req)).toEqual({ id: 12, revision: 3 });
  });

  it("jatuh ke query revision bila body kosong", () => {
    const req = {
      params: { id: "12" },
      body: {},
      query: { revision: "4" },
    };
    expect(draftIdentity(req)).toEqual({ id: 12, revision: 4 });
  });

  it("menolak id tidak valid dengan 400", () => {
    const req = { params: { id: "0" }, body: { revision: 1 }, query: {} };
    expect(() => draftIdentity(req)).toThrow(
      expect.objectContaining({ status: 400 })
    );
  });

  it("pullProductionNo menerima nomor produksi yang valid", () => {
    expect(pullProductionNo({ body: { productionNo: "  P.001  " } })).toBe("P.001");
  });

  it("pullProductionNo menolak nomor kosong/panjang dengan 400", () => {
    expect(() => pullProductionNo({ body: {} })).toThrow(
      expect.objectContaining({ status: 400 })
    );
    expect(() =>
      pullProductionNo({ body: { productionNo: "x".repeat(51) } })
    ).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("menolak revision hilang atau bukan integer dengan 400", () => {
    expect(() =>
      draftIdentity({ params: { id: "12" }, body: {}, query: {} })
    ).toThrow(expect.objectContaining({ status: 400 }));
    expect(() =>
      draftIdentity({
        params: { id: "12" },
        body: { revision: 1.5 },
        query: {},
      })
    ).toThrow(expect.objectContaining({ status: 400 }));
  });
});
