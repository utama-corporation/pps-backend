const rules = require("../permintaan-sparepart-rules");

describe("nomor SPRT", () => {
  const des = new Date(2026, 11, 9);

  test("format per bulan, mulai 0001", () => {
    expect(rules.prefixFor(des)).toBe("SPRT/12/26/");
    expect(rules.nextNo(des, null, undefined)).toBe("SPRT/12/26/0001");
    expect(rules.nextNo(des, "SPRT/12/26/0009", undefined)).toBe("SPRT/12/26/0010");
  });

  test("melanjutkan nomor kertas terakhir bila bulannya sama", () => {
    expect(rules.nextNo(des, null, "SPRT/12/26/0005")).toBe("SPRT/12/26/0006");
    expect(rules.nextNo(des, "SPRT/12/26/0007", "SPRT/12/26/0005")).toBe("SPRT/12/26/0008");
    // nomor awal bulan lain diabaikan (urutan reset tiap bulan)
    expect(rules.nextNo(new Date(2027, 0, 2), null, "SPRT/12/26/0005")).toBe("SPRT/01/27/0001");
  });
});

describe("isian item", () => {
  test("valid", () => {
    expect(rules.normalizeItems([{ idItem: "3", qty: 2 }])).toEqual([{ idItem: 3, qty: 2 }]);
  });

  test.each([
    [[], /minimal satu/],
    [[{ idItem: 1, qty: 0 }], /lebih dari 0/],
    [[{ idItem: 1, qty: 1.5 }], /bulat/],
    [[{ idItem: 1, qty: 1 }, { idItem: 1, qty: 2 }], /lebih dari sekali/],
  ])("ditolak %#", (raw, msg) => {
    expect(() => rules.normalizeItems(raw)).toThrow(msg);
  });
});

describe("batas qty", () => {
  const retur = [{ idItem: 1, nama: "Door seal", pcs: 3, pickupPcs: 1, dimintaPcs: 2 }];

  test("sisa = pcs - max(pickup, diminta)", () => {
    expect(rules.sisaPcs(retur[0])).toBe(1);
    expect(rules.sisaPcs({ pcs: 3, pickupPcs: 2, dimintaPcs: 0 })).toBe(1);
    expect(rules.sisaPcs({ pcs: 1, pickupPcs: 0, dimintaPcs: 5 })).toBe(0);
  });

  test("melebihi sisa atau item asing ditolak", () => {
    expect(() => rules.checkAgainstRetur([{ idItem: 1, qty: 1 }], retur)).not.toThrow();
    expect(() => rules.checkAgainstRetur([{ idItem: 1, qty: 2 }], retur)).toThrow(/melebihi sisa \(1 pcs\)/);
    expect(() => rules.checkAgainstRetur([{ idItem: 9, qty: 1 }], retur)).toThrow(/bukan item diganti/);
  });
});
