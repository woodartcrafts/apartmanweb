import { createHash, timingSafeEqual } from "crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db";
import {
  ACCOUNT_TRANSFER_EXPENSE_ITEM_CODE,
  ACCOUNT_TRANSFER_EXPENSE_ITEM_NAME,
  buildAccountTransferExpenseDescription,
  buildAccountTransferPaymentNote,
} from "../utils/accountTransfer";
import { buildDifferenceReport } from "../utils/differenceReport";
import { buildLeftoverNotes } from "../utils/leftoverNotes";
import { importBankStatementFile, previewBankStatementFile } from "./admin";
import { MANUAL_RECONCILE_LOCK_TAG, parsePaymentNoteParts } from "./adminNoteUtils";

/**
 * Otomasyon API'si: yonetici arayuzu/oturumu olmadan, AUTOMATION_API_KEY ile calisan DAR bir
 * uc nokta listesi. Silme, kullanici/yetki degistirme, tahakkuk olusturma burada YOKTUR.
 * Anahtar tanimli degilse ya da 32 karakterden kisaysa tum API kapali (404) kalir.
 */
const router = Router();

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function readProvidedKey(req: Request): string {
  const bearer = req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.slice("Bearer ".length).trim()
    : "";
  const header = typeof req.headers["x-automation-key"] === "string" ? req.headers["x-automation-key"].trim() : "";
  return bearer || header;
}

/** Cagri gucune gore kaba hiz siniri (anahtar dogru olsa bile). */
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Cok fazla istek" },
});

/** Yanlis anahtar denemelerini sinirlar (kaba kuvvet). Basarili istekler sayilmaz. */
const failedAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { message: "Cok fazla hatali deneme" },
});

export function requireAutomationKey(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.AUTOMATION_API_KEY?.trim() ?? "";
  if (expected.length < 32) {
    res.status(404).json({ message: "Otomasyon API kapali" });
    return;
  }
  const provided = readProvidedKey(req);
  if (!provided || !timingSafeEqual(digest(provided), digest(expected))) {
    res.status(401).json({ message: "Yetkisiz" });
    return;
  }
  next();
}

router.use(failedAuthLimiter);
router.use(requireAutomationKey);
router.use(generalLimiter);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const lower = file.originalname.toLowerCase();
    if (lower.endsWith(".xlsx") || lower.endsWith(".csv")) {
      cb(null, true);
    } else {
      cb(new Error("Sadece .xlsx veya .csv kabul edilir"));
    }
  },
});

function log(event: string, detail: Record<string, unknown>): void {
  console.log(`[automation] ${event} ${JSON.stringify(detail)}`);
}

const cents = (value: number | Prisma.Decimal): number => Math.round(Number(value) * 100);

// ---------------------------------------------------------------- okuma

router.get("/leftover-notes", async (req, res) => {
  const raw = String(req.query.days ?? "60").trim().toLowerCase();
  const parsed = Number(raw);
  const days = raw === "all" ? null : Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), 3650) : 60;
  return res.json(await buildLeftoverNotes(days));
});

router.get("/differences", async (_req, res) => {
  return res.json(await buildDifferenceReport());
});

router.get("/apartments/:doorNo", async (req, res) => {
  const doorNo = req.params.doorNo.trim();
  const apartment = await prisma.apartment.findFirst({
    where: { doorNo },
    select: { id: true, doorNo: true, ownerFullName: true },
  });
  if (!apartment) {
    return res.status(404).json({ message: "Daire bulunamadi" });
  }

  const charges = await prisma.charge.findMany({
    where: { apartmentId: apartment.id, amount: { gt: 0 } },
    select: {
      id: true,
      periodYear: true,
      periodMonth: true,
      amount: true,
      dueDate: true,
      status: true,
      chargeType: { select: { name: true } },
      paymentItems: { select: { amount: true } },
    },
    orderBy: [{ dueDate: "desc" }, { periodYear: "desc" }, { periodMonth: "desc" }],
    take: 60,
  });

  const payments = await prisma.payment.findMany({
    where: {
      OR: [{ itemLinks: { some: { charge: { apartmentId: apartment.id } } } }, { note: { contains: `DOOR:${doorNo}` } }],
    },
    select: {
      id: true,
      paidAt: true,
      totalAmount: true,
      note: true,
      itemLinks: {
        select: {
          chargeId: true,
          amount: true,
          charge: { select: { periodYear: true, periodMonth: true, chargeType: { select: { name: true } } } },
        },
      },
    },
    orderBy: { paidAt: "desc" },
    take: 80,
  });

  const ownPayments = payments.filter((payment) => {
    const parts = parsePaymentNoteParts(payment.note);
    const doorTag = parts.find((p) => p.startsWith("DOOR:"));
    return doorTag ? doorTag.slice(5).trim() === doorNo : payment.itemLinks.length > 0;
  });

  return res.json({
    apartment,
    charges: charges.map((charge) => {
      const paid = charge.paymentItems.reduce((sum, item) => sum + Number(item.amount), 0);
      return {
        id: charge.id,
        period: `${charge.periodYear}-${String(charge.periodMonth).padStart(2, "0")}`,
        type: charge.chargeType.name,
        amount: Number(charge.amount),
        dueDate: charge.dueDate.toISOString().slice(0, 10),
        status: charge.status,
        paid: Math.round(paid * 100) / 100,
        remaining: Math.round((Number(charge.amount) - paid) * 100) / 100,
      };
    }),
    payments: ownPayments.slice(0, 30).map((payment) => ({
      id: payment.id,
      paidAt: payment.paidAt.toISOString().slice(0, 10),
      total: Number(payment.totalAmount),
      note: (payment.note ?? "").slice(0, 300),
      items: payment.itemLinks.map((item) => ({
        chargeId: item.chargeId,
        amount: Number(item.amount),
        charge: `${item.charge.periodYear}-${String(item.charge.periodMonth).padStart(2, "0")} ${item.charge.chargeType.name}`,
      })),
    })),
  });
});

router.get("/payments/by-ref/:ref", async (req, res) => {
  const ref = req.params.ref.trim();
  if (!ref) {
    return res.status(400).json({ message: "Referans gerekli" });
  }
  const payments = await prisma.payment.findMany({
    where: { note: { startsWith: `BANK_REF:${ref}` } },
    select: {
      id: true,
      paidAt: true,
      totalAmount: true,
      note: true,
      itemLinks: { select: { chargeId: true, amount: true } },
    },
    take: 10,
  });
  return res.json({
    payments: payments.map((payment) => ({
      id: payment.id,
      paidAt: payment.paidAt.toISOString().slice(0, 10),
      total: Number(payment.totalAmount),
      note: payment.note,
      items: payment.itemLinks.map((item) => ({ chargeId: item.chargeId, amount: Number(item.amount) })),
    })),
  });
});

/**
 * Toplu denetim (salt okunur): tarih araligindaki tum odemeler, notlari ve bagli tahakkuklariyla.
 * Banka ekstresiyle satir satir karsilastirmak icindir.
 */
router.get("/audit/payments", async (req, res) => {
  const parseDay = (value: unknown, fallback: Date): Date => {
    const text = typeof value === "string" ? value.trim() : "";
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00.000Z`) : fallback;
    return Number.isNaN(date.getTime()) ? fallback : date;
  };
  const now = new Date();
  const from = parseDay(req.query.from, new Date(now.getTime() - 400 * 24 * 3600 * 1000));
  const to = parseDay(req.query.to, new Date(now.getTime() + 24 * 3600 * 1000));

  const payments = await prisma.payment.findMany({
    where: { paidAt: { gte: from, lte: to } },
    select: {
      id: true,
      paidAt: true,
      totalAmount: true,
      note: true,
      itemLinks: {
        select: {
          chargeId: true,
          amount: true,
          charge: {
            select: {
              periodYear: true,
              periodMonth: true,
              amount: true,
              dueDate: true,
              apartment: { select: { doorNo: true } },
              chargeType: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: { paidAt: "asc" },
    take: 5000,
  });

  return res.json({
    count: payments.length,
    payments: payments.map((payment) => ({
      id: payment.id,
      paidAt: payment.paidAt.toISOString(),
      total: Number(payment.totalAmount),
      note: payment.note ?? "",
      items: payment.itemLinks.map((item) => ({
        chargeId: item.chargeId,
        amount: Number(item.amount),
        door: item.charge.apartment.doorNo,
        period: `${item.charge.periodYear}-${String(item.charge.periodMonth).padStart(2, "0")}`,
        type: item.charge.chargeType.name,
        chargeAmount: Number(item.charge.amount),
        dueDate: item.charge.dueDate.toISOString().slice(0, 10),
      })),
    })),
  });
});

/** Toplu denetim (salt okunur): tarih araligindaki giderler. */
router.get("/audit/expenses", async (req, res) => {
  const parseDay = (value: unknown, fallback: Date): Date => {
    const text = typeof value === "string" ? value.trim() : "";
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00.000Z`) : fallback;
    return Number.isNaN(date.getTime()) ? fallback : date;
  };
  const now = new Date();
  const from = parseDay(req.query.from, new Date(now.getTime() - 400 * 24 * 3600 * 1000));
  const to = parseDay(req.query.to, new Date(now.getTime() + 24 * 3600 * 1000));
  const expenses = await prisma.expense.findMany({
    where: { spentAt: { gte: from, lte: to } },
    select: {
      id: true,
      spentAt: true,
      amount: true,
      paymentMethod: true,
      description: true,
      reference: true,
      expenseItem: { select: { name: true } },
    },
    orderBy: { spentAt: "asc" },
    take: 5000,
  });
  return res.json({
    count: expenses.length,
    expenses: expenses.map((e) => ({
      id: e.id,
      spentAt: e.spentAt.toISOString().slice(0, 10),
      amount: Number(e.amount),
      method: e.paymentMethod,
      item: e.expenseItem.name,
      description: e.description ?? "",
      reference: e.reference ?? "",
    })),
  });
});

// ---------------------------------------------------------------- ekstre

router.post("/bank-statement/preview", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "File is required" });
  }
  const result = await previewBankStatementFile(req.file);
  log("statement-preview", { file: req.file.originalname, rows: result.rowCount, new: result.newCount });
  return res.json(result);
});

router.post("/bank-statement/import", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "File is required" });
  }
  const outcome = await importBankStatementFile(req.file);
  log("statement-import", { file: req.file.originalname, status: outcome.status });
  return res.status(outcome.status).json(outcome.body);
});

// ---------------------------------------------------------------- yeniden dagitim

const reallocateSchema = z.object({
  reason: z.string().trim().min(3).max(300),
  dryRun: z.boolean().optional().default(true),
  /** Odemenin notunda DOOR yoksa (dagitimsiz odeme) ya da yanlis daireye yazildiysa daire no elle verilir. */
  doorNo: z.string().trim().min(1).max(10).optional(),
  items: z
    .array(z.object({ chargeId: z.string().min(1), amount: z.number().positive().max(10_000_000) }))
    .max(40),
});

/** Etiketleri yeni dagitima gore gunceller: eski UNAPPLIED etiketleri atilir, kilit eklenir. */
export function buildReallocatedNote(note: string | null, leftoverCents: number): string {
  const parts = parsePaymentNoteParts(note);
  const hadNoOpenDebt = parts.some((p) => p.toUpperCase().startsWith("UNAPPLIED:NO_OPEN_DEBT"));
  const kept = parts.filter((p) => !p.toUpperCase().startsWith("UNAPPLIED:"));
  if (leftoverCents > 0) {
    kept.push(hadNoOpenDebt ? "UNAPPLIED:NO_OPEN_DEBT" : `UNAPPLIED:OVERPAYMENT:${(leftoverCents / 100).toFixed(2)}`);
  }
  if (!kept.some((p) => p.trim().toUpperCase() === MANUAL_RECONCILE_LOCK_TAG)) {
    kept.push(MANUAL_RECONCILE_LOCK_TAG);
  }
  return kept.join(" | ");
}

router.post("/payments/:id/reallocate", async (req, res) => {
  const parsed = reallocateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid request", errors: parsed.error.issues });
  }
  const { items, reason, dryRun, doorNo: doorNoOverride } = parsed.data;

  const outcome = await prisma.$transaction(
    async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          paidAt: true,
          totalAmount: true,
          note: true,
          itemLinks: { select: { id: true, chargeId: true, amount: true } },
        },
      });
      if (!payment) {
        return { status: 404, body: { message: "Odeme bulunamadi" } };
      }
      const doorTag = parsePaymentNoteParts(payment.note).find((p) => p.startsWith("DOOR:"));
      const doorNo = doorNoOverride ?? doorTag?.slice(5).trim();
      if (!doorNo) {
        return { status: 400, body: { message: "Odemenin daire bilgisi (DOOR) yok, yeniden dagitilamaz" } };
      }
      const apartment = await tx.apartment.findFirst({ where: { doorNo }, select: { id: true } });
      if (!apartment) {
        return { status: 400, body: { message: "Daire bulunamadi" } };
      }

      const chargeIds = [...new Set(items.map((item) => item.chargeId))];
      if (chargeIds.length !== items.length) {
        return { status: 400, body: { message: "Ayni tahakkuk birden fazla kez verilemez" } };
      }
      const newCharges = await tx.charge.findMany({
        where: { id: { in: chargeIds } },
        select: { id: true, apartmentId: true, amount: true },
      });
      if (newCharges.length !== chargeIds.length) {
        return { status: 400, body: { message: "Bilinmeyen tahakkuk var" } };
      }
      if (newCharges.some((charge) => charge.apartmentId !== apartment.id)) {
        return { status: 400, body: { message: "Tahakkuklar odemenin dairesine ait olmali" } };
      }

      const totalCents = cents(payment.totalAmount);
      const itemsCents = items.reduce((sum, item) => sum + cents(item.amount), 0);
      if (itemsCents > totalCents) {
        return { status: 400, body: { message: "Kalemler odeme tutarini asiyor" } };
      }

      // Her tahakkukun BASKA odemelerle kapanan kismi: yeni tutar kalan borcu asamaz.
      const oldChargeIds = payment.itemLinks.map((link) => link.chargeId);
      const touchedIds = [...new Set([...chargeIds, ...oldChargeIds])];
      const others = await tx.paymentItem.groupBy({
        by: ["chargeId"],
        where: { chargeId: { in: touchedIds }, paymentId: { not: payment.id } },
        _sum: { amount: true },
      });
      const othersPaid = new Map(others.map((row) => [row.chargeId, cents(row._sum.amount ?? 0)]));
      for (const charge of newCharges) {
        const wanted = cents(items.find((item) => item.chargeId === charge.id)!.amount);
        if ((othersPaid.get(charge.id) ?? 0) + wanted > cents(charge.amount)) {
          return { status: 400, body: { message: "Bir tahakkuka kalan borcundan fazla yazilamaz", chargeId: charge.id } };
        }
      }

      const before = {
        note: payment.note,
        items: payment.itemLinks.map((link) => ({ chargeId: link.chargeId, amount: Number(link.amount) })),
      };
      const leftoverCents = totalCents - itemsCents;
      let newNote = buildReallocatedNote(payment.note, leftoverCents);
      if (doorNoOverride && doorNoOverride !== doorTag?.slice(5).trim()) {
        // Daire elle verildi: nottaki DOOR etiketi yenisiyle degisir (yoksa eklenir).
        const noteParts = parsePaymentNoteParts(newNote).filter(
          (part) => !part.startsWith("DOOR:") && !part.toUpperCase().startsWith("UNCLASSIFIED_COLLECTION:")
        );
        noteParts.splice(Math.min(noteParts.length, 2), 0, `DOOR:${doorNoOverride}`);
        newNote = noteParts.join(" | ");
      }
      const after = { note: newNote, items: items.map((item) => ({ chargeId: item.chargeId, amount: item.amount })) };

      // Etkilenen tahakkuklarin yeni durumu (yazmadan once de hesaplanir, dry-run bunu gosterir).
      const chargeRows = await tx.charge.findMany({
        where: { id: { in: touchedIds } },
        select: { id: true, amount: true, status: true },
      });
      const statusPlan = chargeRows.map((charge) => {
        const wanted = cents(items.find((item) => item.chargeId === charge.id)?.amount ?? 0);
        const paid = (othersPaid.get(charge.id) ?? 0) + wanted;
        const nextStatus = paid >= cents(charge.amount) ? "CLOSED" : "OPEN";
        return { chargeId: charge.id, paid: paid / 100, amount: Number(charge.amount), from: charge.status, to: nextStatus };
      });

      if (dryRun) {
        return { status: 200, body: { dryRun: true, doorNo, before, after, leftover: leftoverCents / 100, charges: statusPlan } };
      }

      await tx.paymentItem.deleteMany({ where: { paymentId: payment.id } });
      for (const item of items) {
        await tx.paymentItem.create({
          data: { paymentId: payment.id, chargeId: item.chargeId, amount: new Prisma.Decimal(item.amount.toFixed(2)) },
        });
      }
      await tx.payment.update({ where: { id: payment.id }, data: { note: newNote } });
      for (const plan of statusPlan) {
        if (plan.from === plan.to) continue;
        await tx.charge.update({
          where: { id: plan.chargeId },
          data: plan.to === "CLOSED" ? { status: "CLOSED", closedAt: new Date() } : { status: "OPEN", closedAt: null },
        });
      }
      await tx.auditActionLog.create({
        data: {
          actionType: "EDIT",
          entityType: "PAYMENT",
          entityId: payment.id,
          actorUserId: null,
          before: { source: "automation-api", reason, ...before } as Prisma.InputJsonValue,
          after: { source: "automation-api", reason, ...after } as Prisma.InputJsonValue,
          undoKind: null,
          undoPayload: Prisma.JsonNull,
        },
      });
      return { status: 200, body: { dryRun: false, doorNo, before, after, leftover: leftoverCents / 100, charges: statusPlan } };
    },
    { timeout: 20000 }
  );

  log("reallocate", { payment: req.params.id, dryRun, status: outcome.status, reason });
  return res.status(outcome.status).json(outcome.body);
});

// ---------------------------------------------------------------- odemeyi bolme

const splitSchema = z.object({
  reason: z.string().trim().min(3).max(300),
  dryRun: z.boolean().optional().default(true),
  /** Her parca bir daireye gider; tutarlar toplami odeme tutarina esit olmali. */
  parts: z
    .array(
      z.object({
        doorNo: z.string().trim().min(1).max(10),
        amount: z.number().positive().max(10_000_000),
        items: z
          .array(z.object({ chargeId: z.string().min(1), amount: z.number().positive().max(10_000_000) }))
          .max(40),
      })
    )
    .min(2)
    .max(10),
});

/** Bolunen parcanin notu: banka referansi/aciklamasi korunur, daire ve bolme etiketi eklenir. */
export function buildSplitPartNote(originalNote: string | null, doorNo: string, leftoverCents: number): string {
  const preserved = parsePaymentNoteParts(originalNote).filter(
    (part) => part.startsWith("BANK_REF:") || part.startsWith("BANK_DESC:") || part.startsWith("PAYMENT_UPLOAD:")
  );
  const parts = [...preserved, `DOOR:${doorNo}`, "BANK_SPLIT:MANUAL"];
  if (leftoverCents > 0) parts.push(`UNAPPLIED:OVERPAYMENT:${(leftoverCents / 100).toFixed(2)}`);
  parts.push(MANUAL_RECONCILE_LOCK_TAG);
  return parts.join(" | ");
}

router.post("/payments/:id/split", async (req, res) => {
  const parsed = splitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid request", errors: parsed.error.issues });
  }
  const { parts, reason, dryRun } = parsed.data;

  const outcome = await prisma.$transaction(
    async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          paidAt: true,
          totalAmount: true,
          method: true,
          note: true,
          importBatchId: true,
          createdById: true,
          itemLinks: { select: { chargeId: true, amount: true } },
        },
      });
      if (!payment) return { status: 404, body: { message: "Odeme bulunamadi" } };

      const totalCents = cents(payment.totalAmount);
      if (parts.reduce((sum, part) => sum + cents(part.amount), 0) !== totalCents) {
        return { status: 400, body: { message: "Parca tutarlari toplami odeme tutarina esit olmali", total: totalCents / 100 } };
      }

      const doorNos = [...new Set(parts.map((part) => part.doorNo))];
      const apartments = await tx.apartment.findMany({ where: { doorNo: { in: doorNos } }, select: { id: true, doorNo: true } });
      if (apartments.length !== doorNos.length) return { status: 400, body: { message: "Daire bulunamadi" } };
      const apartmentByDoor = new Map(apartments.map((a) => [a.doorNo, a.id]));

      const allChargeIds = parts.flatMap((part) => part.items.map((item) => item.chargeId));
      if (new Set(allChargeIds).size !== allChargeIds.length) {
        return { status: 400, body: { message: "Ayni tahakkuk birden fazla kez verilemez" } };
      }
      const newCharges = await tx.charge.findMany({
        where: { id: { in: allChargeIds } },
        select: { id: true, apartmentId: true, amount: true },
      });
      if (newCharges.length !== allChargeIds.length) return { status: 400, body: { message: "Bilinmeyen tahakkuk var" } };
      const chargeById = new Map(newCharges.map((charge) => [charge.id, charge]));

      for (const part of parts) {
        const partItemsCents = part.items.reduce((sum, item) => sum + cents(item.amount), 0);
        if (partItemsCents > cents(part.amount)) {
          return { status: 400, body: { message: "Parca kalemleri parca tutarini asiyor", doorNo: part.doorNo } };
        }
        if (part.items.some((item) => chargeById.get(item.chargeId)!.apartmentId !== apartmentByDoor.get(part.doorNo))) {
          return { status: 400, body: { message: "Tahakkuklar parcanin dairesine ait olmali", doorNo: part.doorNo } };
        }
      }

      // Tahakkukun BASKA odemelerle kapanan kismi: yeni tutar kalan borcu asamaz.
      const oldChargeIds = payment.itemLinks.map((link) => link.chargeId);
      const touchedIds = [...new Set([...allChargeIds, ...oldChargeIds])];
      const others = await tx.paymentItem.groupBy({
        by: ["chargeId"],
        where: { chargeId: { in: touchedIds }, paymentId: { not: payment.id } },
        _sum: { amount: true },
      });
      const othersPaid = new Map(others.map((row) => [row.chargeId, cents(row._sum.amount ?? 0)]));
      for (const part of parts) {
        for (const item of part.items) {
          const charge = chargeById.get(item.chargeId)!;
          if ((othersPaid.get(charge.id) ?? 0) + cents(item.amount) > cents(charge.amount)) {
            return { status: 400, body: { message: "Bir tahakkuka kalan borcundan fazla yazilamaz", chargeId: charge.id } };
          }
        }
      }

      const plannedParts = parts.map((part) => {
        const leftover = cents(part.amount) - part.items.reduce((sum, item) => sum + cents(item.amount), 0);
        return { ...part, leftover: leftover / 100, note: buildSplitPartNote(payment.note, part.doorNo, leftover) };
      });

      const chargeRows = await tx.charge.findMany({
        where: { id: { in: touchedIds } },
        select: { id: true, amount: true, status: true },
      });
      const wantedByCharge = new Map(parts.flatMap((part) => part.items).map((item) => [item.chargeId, cents(item.amount)]));
      const statusPlan = chargeRows.map((charge) => {
        const paid = (othersPaid.get(charge.id) ?? 0) + (wantedByCharge.get(charge.id) ?? 0);
        const nextStatus = paid >= cents(charge.amount) ? "CLOSED" : "OPEN";
        return { chargeId: charge.id, paid: paid / 100, amount: Number(charge.amount), from: charge.status, to: nextStatus };
      });

      const before = {
        total: totalCents / 100,
        note: payment.note,
        items: payment.itemLinks.map((link) => ({ chargeId: link.chargeId, amount: Number(link.amount) })),
      };
      const after = plannedParts.map((part) => ({ doorNo: part.doorNo, amount: part.amount, leftover: part.leftover, note: part.note, items: part.items }));

      if (dryRun) {
        return { status: 200, body: { dryRun: true, before, after, charges: statusPlan } };
      }

      const createdIds: string[] = [];
      for (const [index, part] of plannedParts.entries()) {
        let paymentId = payment.id;
        if (index === 0) {
          await tx.paymentItem.deleteMany({ where: { paymentId: payment.id } });
          await tx.payment.update({
            where: { id: payment.id },
            data: { totalAmount: new Prisma.Decimal(part.amount.toFixed(2)), note: part.note },
          });
        } else {
          const created = await tx.payment.create({
            data: {
              paidAt: payment.paidAt,
              totalAmount: new Prisma.Decimal(part.amount.toFixed(2)),
              method: payment.method,
              note: part.note,
              importBatchId: payment.importBatchId,
              createdById: payment.createdById,
            },
            select: { id: true },
          });
          paymentId = created.id;
          createdIds.push(created.id);
        }
        for (const item of part.items) {
          await tx.paymentItem.create({
            data: { paymentId, chargeId: item.chargeId, amount: new Prisma.Decimal(item.amount.toFixed(2)) },
          });
        }
      }
      for (const plan of statusPlan) {
        if (plan.from === plan.to) continue;
        await tx.charge.update({
          where: { id: plan.chargeId },
          data: plan.to === "CLOSED" ? { status: "CLOSED", closedAt: new Date() } : { status: "OPEN", closedAt: null },
        });
      }
      await tx.auditActionLog.create({
        data: {
          actionType: "EDIT",
          entityType: "PAYMENT",
          entityId: payment.id,
          actorUserId: null,
          before: { source: "automation-api", reason, ...before } as Prisma.InputJsonValue,
          after: { source: "automation-api", reason, parts: after, createdPaymentIds: createdIds } as Prisma.InputJsonValue,
          undoKind: null,
          undoPayload: Prisma.JsonNull,
        },
      });
      return { status: 200, body: { dryRun: false, before, after, createdPaymentIds: createdIds, charges: statusPlan } };
    },
    { timeout: 20000 }
  );

  log("split", { payment: req.params.id, dryRun, status: outcome.status, reason });
  return res.status(outcome.status).json(outcome.body);
});

// ---------------------------------------------------------------- yanlis ice aktarilan kayitlari silme

const removeImportedSchema = z.object({
  reason: z.string().trim().min(3).max(300),
  dryRun: z.boolean().optional().default(true),
  expenseIds: z.array(z.string().min(1)).max(20).optional().default([]),
  paymentIds: z.array(z.string().min(1)).max(20).optional().default([]),
});

/**
 * Bir ekstre ice aktarmasinda yanlislikla ikinci kez eklenen kayitlari siler. Dar tutuldu:
 * yalniz o ice aktarma grubuna ait kayitlar silinir, odemenin hicbir tahakkuka bagli kalemi olmamali.
 */
router.post("/import-batches/:batchId/remove-records", async (req, res) => {
  const parsed = removeImportedSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid request", errors: parsed.error.issues });
  }
  const { reason, dryRun, expenseIds, paymentIds } = parsed.data;
  if (expenseIds.length + paymentIds.length === 0) {
    return res.status(400).json({ message: "Silinecek kayit verilmedi" });
  }
  const batchId = req.params.batchId;

  const outcome = await prisma.$transaction(
    async (tx) => {
      const expenses = await tx.expense.findMany({ where: { id: { in: expenseIds } } });
      const payments = await tx.payment.findMany({
        where: { id: { in: paymentIds } },
        include: { itemLinks: { select: { id: true } } },
      });
      if (expenses.length !== expenseIds.length || payments.length !== paymentIds.length) {
        return { status: 404, body: { message: "Kayitlardan bazilari bulunamadi" } };
      }
      const foreign = [...expenses, ...payments].filter((row) => row.importBatchId !== batchId);
      if (foreign.length > 0) {
        return { status: 400, body: { message: "Kayitlar bu ice aktarma grubuna ait degil", ids: foreign.map((row) => row.id) } };
      }
      const linked = payments.filter((payment) => payment.itemLinks.length > 0);
      if (linked.length > 0) {
        return { status: 400, body: { message: "Tahakkuka bagli odeme silinemez", ids: linked.map((payment) => payment.id) } };
      }

      const plan = {
        expenses: expenses.map((e) => ({ id: e.id, date: e.spentAt.toISOString().slice(0, 10), amount: Number(e.amount), description: e.description ?? "" })),
        payments: payments.map((p) => ({ id: p.id, date: p.paidAt.toISOString().slice(0, 10), amount: Number(p.totalAmount), note: p.note ?? "" })),
      };
      if (dryRun) return { status: 200, body: { dryRun: true, ...plan } };

      for (const expense of expenses) {
        await tx.expense.delete({ where: { id: expense.id } });
        await tx.auditActionLog.create({
          data: {
            actionType: "DELETE",
            entityType: "EXPENSE",
            entityId: expense.id,
            actorUserId: null,
            before: { source: "automation-api", reason, batchId, amount: Number(expense.amount), description: expense.description ?? "", reference: expense.reference ?? "" } as Prisma.InputJsonValue,
            after: Prisma.JsonNull,
            undoKind: null,
            undoPayload: Prisma.JsonNull,
          },
        });
      }
      for (const payment of payments) {
        await tx.payment.delete({ where: { id: payment.id } });
        await tx.auditActionLog.create({
          data: {
            actionType: "DELETE",
            entityType: "PAYMENT",
            entityId: payment.id,
            actorUserId: null,
            before: { source: "automation-api", reason, batchId, amount: Number(payment.totalAmount), note: payment.note ?? "" } as Prisma.InputJsonValue,
            after: Prisma.JsonNull,
            undoKind: null,
            undoPayload: Prisma.JsonNull,
          },
        });
      }
      return { status: 200, body: { dryRun: false, ...plan } };
    },
    { timeout: 20000 }
  );

  log("remove-imported-records", { batch: batchId, dryRun, status: outcome.status, reason });
  return res.status(outcome.status).json(outcome.body);
});

// ---------------------------------------------------------------- gider kalemini degistirme

const setExpenseItemSchema = z.object({
  reason: z.string().trim().min(3).max(300),
  dryRun: z.boolean().optional().default(true),
  itemName: z.string().trim().min(1).max(100),
});

/** Tek bir giderin kalemini (kategorisini) degistirir. Tutar, tarih ve odeme yontemi degismez; denetim kaydi yazilir. */
router.post("/expenses/:id/set-item", async (req, res) => {
  const parsed = setExpenseItemSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid request", errors: parsed.error.issues });
  }
  const { reason, dryRun, itemName } = parsed.data;
  const expenseId = req.params.id;

  const outcome = await prisma.$transaction(
    async (tx) => {
      const expense = await tx.expense.findUnique({ where: { id: expenseId }, include: { expenseItem: true } });
      if (!expense) return { status: 404, body: { message: "Gider bulunamadi" } };
      const target = await tx.expenseItemDefinition.findFirst({ where: { name: itemName, isActive: true } });
      if (!target) return { status: 404, body: { message: "Gider kalemi bulunamadi", itemName } };

      const plan = {
        id: expense.id,
        date: expense.spentAt.toISOString().slice(0, 10),
        amount: Number(expense.amount),
        description: expense.description ?? "",
        fromItem: expense.expenseItem.name,
        toItem: target.name,
      };
      if (dryRun || expense.expenseItemId === target.id) {
        return { status: 200, body: { dryRun: true, unchanged: expense.expenseItemId === target.id, ...plan } };
      }

      await tx.expense.update({ where: { id: expense.id }, data: { expenseItemId: target.id } });
      await tx.auditActionLog.create({
        data: {
          actionType: "EDIT",
          entityType: "EXPENSE",
          entityId: expense.id,
          actorUserId: null,
          before: { source: "automation-api", reason, expenseItem: expense.expenseItem.name } as Prisma.InputJsonValue,
          after: { source: "automation-api", reason, expenseItem: target.name } as Prisma.InputJsonValue,
          undoKind: null,
          undoPayload: Prisma.JsonNull,
        },
      });
      return { status: 200, body: { dryRun: false, ...plan } };
    },
    { timeout: 20000 }
  );

  log("set-expense-item", { expense: expenseId, dryRun, status: outcome.status, reason });
  return res.status(outcome.status).json(outcome.body);
});

// ---------------------------------------------------------------- nakit kasadan bankaya yatirma

const cashDepositSchema = z.object({
  reason: z.string().trim().min(3).max(300),
  dryRun: z.boolean().optional().default(true),
  /** Ekstredeki satirin referansi (BANK_REF). Ayni referans ikinci kez islenmez. */
  reference: z.string().trim().min(5).max(120),
  /** Ekstredeki islem zamani (ISO, ornegin 2026-12-21T18:06:49+03:00). */
  occurredAt: z.string().datetime({ offset: true }),
  amount: z.number().positive().max(10_000_000),
  /** Ekstredeki aciklamanin aynisi (degistirilmeden saklanir). */
  description: z.string().trim().min(1).max(500),
});

/**
 * Nakit kasada toplanan paranin bankaya yatirilmasini kaydeder; ekstre satiri daire tahsilati olarak ISLENMEZ.
 * - Banka tarafi: BANK_TRANSFER tahsilat (daireye bagli degil, ACCOUNT_TRANSFER:KASA_TO_TL) -> banka bakiyesine girer.
 * - Kasa tarafi: ayni tutarda NAKIT cikis (Hesaplar Arasi Virman kalemi) -> nakit kasa duser; gider raporlarina girmez.
 */
router.post("/cash-deposits", async (req, res) => {
  const parsed = cashDepositSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid request", errors: parsed.error.issues });
  }
  const { reason, dryRun, reference, occurredAt, amount, description } = parsed.data;
  const when = new Date(occurredAt);
  const expenseReference = `KASA_YATIRMA:${reference}`;

  const outcome = await prisma.$transaction(
    async (tx) => {
      const existingPayment = await tx.payment.findFirst({
        where: { note: { startsWith: `BANK_REF:${reference}` } },
        select: { id: true },
      });
      const existingExpense = await tx.expense.findFirst({
        where: { reference: expenseReference },
        select: { id: true },
      });
      if (existingPayment || existingExpense) {
        return {
          status: 409,
          body: { message: "Bu referans daha once islenmis", paymentId: existingPayment?.id, expenseId: existingExpense?.id },
        };
      }

      const paymentNote = buildAccountTransferPaymentNote({ reference, description, direction: "KASA_TO_TL" });
      const expenseDescription = buildAccountTransferExpenseDescription({
        direction: "KASA_TO_TL",
        description: `Nakit kasadan bankaya yatirma | ${description}`,
      });
      const plan = {
        occurredAt: when.toISOString(),
        amount,
        bankSide: { method: "BANK_TRANSFER", note: paymentNote },
        cashSide: { method: "CASH", item: ACCOUNT_TRANSFER_EXPENSE_ITEM_NAME, description: expenseDescription, reference: expenseReference },
      };
      if (dryRun) {
        return { status: 200, body: { dryRun: true, ...plan } };
      }

      const item = await tx.expenseItemDefinition.upsert({
        where: { code: ACCOUNT_TRANSFER_EXPENSE_ITEM_CODE },
        update: { name: ACCOUNT_TRANSFER_EXPENSE_ITEM_NAME, isActive: true },
        create: { code: ACCOUNT_TRANSFER_EXPENSE_ITEM_CODE, name: ACCOUNT_TRANSFER_EXPENSE_ITEM_NAME, isActive: true },
      });
      const payment = await tx.payment.create({
        data: { paidAt: when, totalAmount: amount, method: "BANK_TRANSFER", note: paymentNote },
        select: { id: true },
      });
      const expense = await tx.expense.create({
        data: {
          expenseItemId: item.id,
          spentAt: when,
          amount,
          paymentMethod: "CASH",
          description: expenseDescription,
          reference: expenseReference,
        },
        select: { id: true },
      });
      for (const [entityType, entityId] of [
        ["PAYMENT", payment.id],
        ["EXPENSE", expense.id],
      ] as const) {
        await tx.auditActionLog.create({
          data: {
            actionType: "EDIT",
            entityType,
            entityId,
            actorUserId: null,
            before: { source: "automation-api", reason, kind: "CASH_DEPOSIT", state: "YOK" } as Prisma.InputJsonValue,
            after: { source: "automation-api", reason, kind: "CASH_DEPOSIT", state: "OLUSTURULDU", reference, amount } as Prisma.InputJsonValue,
            undoKind: null,
            undoPayload: Prisma.JsonNull,
          },
        });
      }
      return { status: 201, body: { dryRun: false, paymentId: payment.id, expenseId: expense.id, ...plan } };
    },
    { timeout: 20000 }
  );

  log("cash-deposit", { reference, amount, dryRun, status: outcome.status, reason });
  return res.status(outcome.status).json(outcome.body);
});

export default router;
