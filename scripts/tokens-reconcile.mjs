#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════
// شهریار — tokens-reconcile.mjs (مصالحه‌ی کیف‌های توکن با دفتر تراکنش)
// ═══════════════════════════════════════════════════════════════
// دفتر تراکنش (token_transactions) تغییرناپذیر است و «منبع حقیقت»
// مالی اقتصاد توکن است؛ این اسکریپت آمار مادام‌العمر کیف‌ها را از
// همان دفتر بازسازی و مغایرت را گزارش/اصلاح می‌کند.
//
// چرا لازم است؟ تا قبل از Task 82، applyGrant هر مقدار مثبتی را به
// lifetimeGranted اضافه می‌کرد — یعنی «خریدها» هم به‌عنوان «هدیه»
// شمرده می‌شدند و کسر مدیریتی به‌عنوان «مصرف». این اسکریپت تاریخچه‌ی
// موجود را با معنای درست بازسازی می‌کند.
//
// معنای درست شمارنده‌ها:
//   lifetimeGranted    = signup_bonus + daily_bonus + admin_grant + economy_upgrade (فقط هدیه‌ها)
//   lifetimePurchased  = purchase (فقط خریدهای واقعی)
//   lifetimeSpent      = مصرف AI (spend) منهای بازگشت‌ها (refund)
//   balance            = جمع کل دفتر (هر تغییر موجودی رکورد دارد)
//
// سیاست ایمنی: فقط کیف‌هایی که «حداقل یک تراکنش» دارند بازسازی می‌شوند؛
// کیف بدون دفتر (رکوردی ندارد ولی موجودی/شمارنده ≠ صفر) هرگز دست نمی‌خورد
// و فقط برای بررسی دستی گزارش می‌شود — از صفرکردن موجودی بی‌دفتر جلوگیری است.
//
// اجرا:
//   node --env-file=.env scripts/tokens-reconcile.mjs           # فقط گزارش (Dry-run)
//   node --env-file=.env scripts/tokens-reconcile.mjs --fix     # اعمال اصلاحات
//
// خروج: 0 = سازگار (یا اصلاح شد) | 1 = مغایرت یافت شد (بدون --fix)
// ═══════════════════════════════════════════════════════════════
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const FIX = process.argv.includes("--fix");
const fa = (n) => Number(n).toLocaleString("fa-IR");

// ─── ۱) دفتر: جمع‌ها به تفکیک کاربر و نوع ───
const ledger = await db.$queryRaw`
  SELECT "userId",
         COALESCE(SUM("amount"), 0)                                          AS ledgerBalance,
         COALESCE(SUM(CASE WHEN "type" IN ('signup_bonus','daily_bonus',
                                            'admin_grant','economy_upgrade')
                            AND "amount" > 0 THEN "amount" ELSE 0 END), 0)    AS granted,
         COALESCE(SUM(CASE WHEN "type" = 'purchase' AND "amount" > 0
                            THEN "amount" ELSE 0 END), 0)                     AS purchased,
         COALESCE(SUM(CASE WHEN "type" = 'spend'  THEN -"amount" ELSE 0 END), 0)
       + COALESCE(SUM(CASE WHEN "type" = 'refund' THEN -"amount" ELSE 0 END), 0) AS spent,
         COUNT(*)                                                             AS txCount
  FROM token_transactions
  GROUP BY "userId"`;

const byUser = new Map(
  ledger.map((r) => [
    r.userId,
    // SQLite SUM/COUNT → BigInt — برای مقایسه‌ی === با number تبدیل لازم است
    {
      ledgerBalance: Number(r.ledgerBalance),
      granted: Number(r.granted),
      purchased: Number(r.purchased),
      spent: Number(r.spent),
      txCount: Number(r.txCount),
    },
  ])
);

// ─── ۲) مقایسه با کیف‌ها ───
const wallets = await db.tokenWallet.findMany({ orderBy: { balance: "desc" } });

const fixable = [];   // دارای دفتر و مغایر
const review = [];    // بدون دفتر ولی شمارنده/موجودی ≠ صفر (دست نمی‌خورد)
for (const w of wallets) {
  const l = byUser.get(w.userId);
  if (!l) {
    if (w.balance !== 0 || w.lifetimeGranted !== 0 || w.lifetimePurchased !== 0 || w.lifetimeSpent !== 0) {
      review.push(w);
    }
    continue;
  }
  const diffs = {};
  if (w.balance !== l.ledgerBalance) diffs.balance = [w.balance, l.ledgerBalance];
  if (w.lifetimeGranted !== l.granted) diffs.lifetimeGranted = [w.lifetimeGranted, l.granted];
  if (w.lifetimePurchased !== l.purchased) diffs.lifetimePurchased = [w.lifetimePurchased, l.purchased];
  if (w.lifetimeSpent !== l.spent) diffs.lifetimeSpent = [w.lifetimeSpent, l.spent];
  if (Object.keys(diffs).length) fixable.push({ w, diffs, txCount: l.txCount });
}

// ─── ۳) گزارش ───
console.log(`کیف‌ها: ${fa(wallets.length)} · دارای دفتر: ${fa(byUser.size)} · مغایر: ${fa(fixable.length)}`);
console.log("─".repeat(60));

for (const { w, diffs, txCount } of fixable) {
  console.log(`⚠ کیف ${w.userId.slice(-8)}… (موجودی فعلی ${fa(w.balance)} · ${fa(txCount)} تراکنش):`);
  for (const [field, [cur, led]] of Object.entries(diffs)) {
    console.log(`    ${field}: ${fa(cur)} → ${fa(led)} (دفتر)`);
  }
}
for (const w of review) {
  console.log(`⚑ کیف ${w.userId.slice(-8)}… بدون دفتر ولی موجودی/شمارنده ≠ صفر (موجودی ${fa(w.balance)}) — «دستی بررسی شود»، اسکریپت دست نمی‌زند`);
}

if (!fixable.length && !review.length) {
  console.log("✅ همه‌ی کیف‌ها با دفتر تراکنش سازگارند — مغایرتی نیست");
} else {
  console.log("─".repeat(60));
  if (FIX) {
    let fixed = 0;
    for (const { w, diffs } of fixable) {
      const data = {};
      if (diffs.balance) data.balance = diffs.balance[1];
      if (diffs.lifetimeGranted) data.lifetimeGranted = diffs.lifetimeGranted[1];
      if (diffs.lifetimePurchased) data.lifetimePurchased = diffs.lifetimePurchased[1];
      if (diffs.lifetimeSpent) data.lifetimeSpent = diffs.lifetimeSpent[1];
      await db.tokenWallet.update({ where: { id: w.id }, data });
      fixed++;
    }
    console.log(`✅ ${fa(fixed)} کیف از دفتر بازسازی شد${review.length ? ` · ${fa(review.length)} کیف برای بررسی دستی باقی ماند` : ""}`);
  } else {
    console.log("برای اصلاح اجرا کنید:  node --env-file=.env scripts/tokens-reconcile.mjs --fix");
    if (fixable.length) process.exitCode = 1;
  }
}

await db.$disconnect();
