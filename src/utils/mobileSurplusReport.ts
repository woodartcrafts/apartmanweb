import { prisma } from "../db";
import { parsePaymentNoteParts, parseRefundedAmountFromNote } from "../routes/adminNoteUtils";
import { getMobileMatrixLastDataAt } from "./mobileMatrixReport";

/**
 * Mobil Fazla Odemeler: hicbir tahakkuka yazilmamis (tahakkukla kapanmamis) tahsilat tutarlari.
 * Her tahsilat icin fazla = odeme tutari - tahakkuklara yazilan toplam - iade edilen tutar.
 * Hesap kapama/acilis (ACCOUNT_TRANSFER, OPENING_BALANCE) gercek tahsilat olmadigi icin disarida kalir.
 * Veri her istekte canli okunur; hicbir sey yazilmaz.
 */
export type SurplusReason = "NO_OPEN_DEBT" | "OVERPAYMENT" | "NO_DOOR" | "UNAPPLIED";

export type SurplusPaymentRow = {
  paymentId: string;
  paidAt: string;
  total: number;
  applied: number;
  refunded: number;
  surplus: number;
  reason: SurplusReason;
  /** Banka aciklamasi (varsa) ya da notun kisa hali. */
  description: string;
};

export type MobileSurplusApartment = {
  /** Daire belirlenemeyen tahsilatlar icin null. */
  doorNo: string | null;
  name: string;
  surplus: number;
  payments: SurplusPaymentRow[];
};

export type MobileSurplusReport = {
  generatedAt: string;
  lastDataAt: string | null;
  totals: { surplus: number; apartmentCount: number; paymentCount: number; noDoor: number };
  apartments: MobileSurplusApartment[];
};

export type SurplusPaymentInput = {
  id: string;
  paidAt: Date;
  totalAmount: number;
  note: string | null;
  appliedAmount: number;
};

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function readTag(parts: string[], prefix: string): string | null {
  const part = parts.find((row) => row.startsWith(prefix));
  return part ? part.slice(prefix.length).trim() || null : null;
}

function compareDoorNo(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b, "tr", { numeric: true });
}

/** Tek tahsilat icin fazla satiri uretir; fazla yoksa ya da hesap kapama/acilis ise null. Saf fonksiyon. */
export function buildSurplusRow(input: SurplusPaymentInput): { doorNo: string | null; row: SurplusPaymentRow } | null {
  const parts = parsePaymentNoteParts(input.note);
  if (
    parts.some((part) => part.startsWith("ACCOUNT_TRANSFER:")) ||
    (input.note ?? "").trimStart().startsWith("OPENING_BALANCE")
  ) {
    return null;
  }

  const refunded = parseRefundedAmountFromNote(input.note);
  const surplus = roundMoney(input.totalAmount - input.appliedAmount - refunded);
  if (surplus <= 0.005) return null;

  const doorNo = readTag(parts, "DOOR:");
  const unappliedTag = parts.find((part) => part.toUpperCase().startsWith("UNAPPLIED:"))?.toUpperCase() ?? "";
  let reason: SurplusReason = "UNAPPLIED";
  if (!doorNo) reason = "NO_DOOR";
  else if (unappliedTag.startsWith("UNAPPLIED:NO_OPEN_DEBT")) reason = "NO_OPEN_DEBT";
  else if (unappliedTag.startsWith("UNAPPLIED:OVERPAYMENT")) reason = "OVERPAYMENT";

  const bankDesc = readTag(parts, "BANK_DESC:");
  return {
    doorNo,
    row: {
      paymentId: input.id,
      paidAt: input.paidAt.toISOString(),
      total: roundMoney(input.totalAmount),
      applied: roundMoney(input.appliedAmount),
      refunded: roundMoney(refunded),
      surplus,
      reason,
      description: (bankDesc ?? parts.filter((p) => !p.startsWith("BANK_REF:")).join(" · ")).slice(0, 160),
    },
  };
}

/** Satirlari daireye gore gruplar; daire no sirali, daire belirsizler en sonda. Saf fonksiyon. */
export function groupSurplusByApartment(
  rows: Array<{ doorNo: string | null; row: SurplusPaymentRow }>,
  nameByDoorNo: Map<string, string>
): MobileSurplusApartment[] {
  const byDoor = new Map<string, MobileSurplusApartment>();
  for (const { doorNo, row } of rows) {
    const key = doorNo ?? "";
    let group = byDoor.get(key);
    if (!group) {
      group = { doorNo, name: doorNo ? nameByDoorNo.get(doorNo) ?? "" : "", surplus: 0, payments: [] };
      byDoor.set(key, group);
    }
    group.surplus = roundMoney(group.surplus + row.surplus);
    group.payments.push(row);
  }
  const groups = [...byDoor.values()];
  for (const group of groups) {
    group.payments.sort((a, b) => b.paidAt.localeCompare(a.paidAt));
  }
  groups.sort((a, b) => {
    if (a.doorNo === null) return 1;
    if (b.doorNo === null) return -1;
    return compareDoorNo(a.doorNo, b.doorNo);
  });
  return groups;
}

export async function buildMobileSurplusReport(): Promise<MobileSurplusReport> {
  const [payments, apartments, lastDataAt] = await Promise.all([
    prisma.payment.findMany({
      select: { id: true, paidAt: true, totalAmount: true, note: true, itemLinks: { select: { amount: true } } },
    }),
    prisma.apartment.findMany({ select: { doorNo: true, ownerFullName: true } }),
    getMobileMatrixLastDataAt(),
  ]);

  const rows = payments
    .map((payment) =>
      buildSurplusRow({
        id: payment.id,
        paidAt: payment.paidAt,
        totalAmount: Number(payment.totalAmount),
        note: payment.note,
        appliedAmount: payment.itemLinks.reduce((sum, link) => sum + Number(link.amount), 0),
      })
    )
    .filter((row): row is NonNullable<typeof row> => row !== null);

  const nameByDoorNo = new Map(apartments.map((a) => [a.doorNo, a.ownerFullName ?? ""]));
  const groups = groupSurplusByApartment(rows, nameByDoorNo);

  return {
    generatedAt: new Date().toISOString(),
    lastDataAt: lastDataAt ? new Date(lastDataAt).toISOString() : null,
    totals: {
      surplus: roundMoney(rows.reduce((sum, r) => sum + r.row.surplus, 0)),
      apartmentCount: groups.filter((g) => g.doorNo !== null).length,
      paymentCount: rows.length,
      noDoor: roundMoney(rows.filter((r) => r.doorNo === null).reduce((sum, r) => sum + r.row.surplus, 0)),
    },
    apartments: groups,
  };
}
