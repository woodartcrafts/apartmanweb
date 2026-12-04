import { describe, expect, it } from "vitest";
import { buildSurplusRow, groupSurplusByApartment } from "./utils/mobileSurplusReport";
import { mapRequestPathToAdminPage } from "./utils/adminPermissions";

function input(note: string | null, total: number, applied: number) {
  return { id: "p1", paidAt: new Date("2026-11-14T10:00:00Z"), totalAmount: total, note, appliedAmount: applied };
}

describe("mobil fazla odemeler", () => {
  it("tahakkuka yazilmayan kismi fazla sayar", () => {
    const r = buildSurplusRow(input("BANK_REF:1 | BANK_DESC:x | DOOR:33 | UNAPPLIED:NO_OPEN_DEBT", 1350, 0));
    expect(r?.doorNo).toBe("33");
    expect(r?.row.surplus).toBe(1350);
    expect(r?.row.reason).toBe("NO_OPEN_DEBT");
  });

  it("kismen dagitilmis odemede sadece artani sayar", () => {
    const r = buildSurplusRow(input("BANK_REF:1 | DOOR:4 | UNAPPLIED:OVERPAYMENT:1300.00", 3400, 2100));
    expect(r?.row.surplus).toBe(1300);
    expect(r?.row.reason).toBe("OVERPAYMENT");
  });

  it("tamamen dagitilmis odemeyi listelemez", () => {
    expect(buildSurplusRow(input("BANK_REF:1 | DOOR:4", 2000, 2000))).toBeNull();
  });

  it("iade edilen tutari fazladan dusar, tamami iade ise listelemez", () => {
    expect(buildSurplusRow(input("BANK_REF:1 | DOOR:82 | REFUNDED:25000.00", 25000, 0))).toBeNull();
    expect(buildSurplusRow(input("BANK_REF:1 | DOOR:82 | REFUNDED:1000.00", 3000, 0))?.row.surplus).toBe(2000);
  });

  it("hesap kapama ve acilis bakiyesini listelemez", () => {
    expect(buildSurplusRow(input("BANK_REF:1 | BANK_DESC:hesap kapama | ACCOUNT_TRANSFER:VADELI_TO_TL", 110000, 0))).toBeNull();
    expect(buildSurplusRow(input('OPENING_BALANCE|{"bankName":"x"}', 120000, 0))).toBeNull();
  });

  it("daire bilgisi olmayan tahsilat 'daire belirlenemedi' olur ve listenin sonuna gider", () => {
    const rows = [
      buildSurplusRow(input("BANK_REF:1 | UNCLASSIFIED_COLLECTION:X | UNAPPLIED:NO_DOOR_NO", 15000, 0))!,
      buildSurplusRow({ ...input("DOOR:10 | UNAPPLIED:NO_OPEN_DEBT", 100, 0), id: "a" })!,
      buildSurplusRow({ ...input("DOOR:2 | UNAPPLIED:NO_OPEN_DEBT", 50, 0), id: "b" })!,
      buildSurplusRow({ ...input("DOOR:2 | UNAPPLIED:NO_OPEN_DEBT", 25, 0), id: "c" })!,
    ];
    expect(rows[0].row.reason).toBe("NO_DOOR");
    const groups = groupSurplusByApartment(rows, new Map([["2", "Ali"]]));
    expect(groups.map((g) => g.doorNo)).toEqual(["2", "10", null]);
    expect(groups[0].surplus).toBe(75);
    expect(groups[0].name).toBe("Ali");
  });

  it("yeni endpoint kendi yetki anahtarina baglidir", () => {
    expect(mapRequestPathToAdminPage("/reports/surplus-payments-mobile", "GET")).toBe("REPORTS_MOBILE_SURPLUS");
  });
});
