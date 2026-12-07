// Mock mssql: setiap query diambil berurutan dari antrean hasil.
const mockQueue = [];
const mockQueries = [];

jest.mock("../../config/db", () => ({
  sql: {
    Int: "Int",
    VarChar: () => "VarChar",
    Request: class {
      input() {
        return this;
      }
      async query(text) {
        mockQueries.push(text);
        return { recordset: mockQueue.shift() ?? [] };
      }
    },
  },
}));

const {
  assertNotDiscontinued,
  assertLabelEditAllowed,
} = require("../discontinue-guard");

const edit = (extra) => ({
  headerTable: "Washing_h",
  keyCol: "NoWashing",
  key: "B.1",
  itemCol: "IdJenisPlastik",
  ...extra,
});
const qty = (newCount, newTotal) => ({
  table: "Washing_d",
  column: "Berat",
  newCount,
  newTotal,
});

beforeEach(() => {
  mockQueue.length = 0;
  mockQueries.length = 0;
});

describe("assertNotDiscontinued", () => {
  test("lolos bila barang tidak discontinue", async () => {
    await expect(assertNotDiscontinued({}, "washing", 1)).resolves.toBeUndefined();
  });

  test("conflict berisi nama barang bila discontinue", async () => {
    mockQueue.push([{ nama: "PP Putih" }]);
    await expect(assertNotDiscontinued({}, "washing", 1)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("PP Putih"),
    });
  });

  test("id kosong diabaikan dan id kembar dicek sekali", async () => {
    await assertNotDiscontinued({}, "washing", [null, undefined, "", 2, "2"]);
    expect(mockQueries).toHaveLength(1);
  });
});

describe("assertLabelEditAllowed", () => {
  test("tanpa perubahan item/qty tidak query sama sekali", async () => {
    await assertLabelEditAllowed({}, "washing", edit({ qty: qty(undefined, undefined) }));
    expect(mockQueries).toHaveLength(0);
  });

  test("ganti ke barang discontinue ditolak", async () => {
    mockQueue.push([{ idItem: 1 }], [{ nama: "X" }]);
    await expect(
      assertLabelEditAllowed({}, "washing", edit({ newItemId: 2 })),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("qty turun atau tetap tidak dicek ke master", async () => {
    mockQueue.push([{ idItem: 1 }], [{ jumlah: 2, total: 50 }]);
    await assertLabelEditAllowed({}, "washing", edit({ qty: qty(2, 45) }));
    expect(mockQueries).toHaveLength(2);
  });

  test("tambah sak pada barang discontinue ditolak", async () => {
    mockQueue.push([{ idItem: 1 }], [{ jumlah: 2, total: 50 }], [{ nama: "X" }]);
    await expect(
      assertLabelEditAllowed({}, "washing", edit({ qty: qty(3, 50) })),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
