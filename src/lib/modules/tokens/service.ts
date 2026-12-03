// ═══════════════════════════════════════════════════════════════
// اقتصاد توکن — سرویس کیف پول (عملیات اتمیک)
//
// اصل طلایی: موجودی فقط از طریق عملیات اتمیک تغییر می‌کند؛
// کسر مصرف (recordUsage در usage.ts) با «کاهش شرطی اتمیک»
// انجام می‌شود تا در درخواست‌های موازی هرگز موجودی منفی نشود.
// ═══════════════════════════════════════════════════════════════
import { db } from "@/lib/db";
import { getTokenSettings } from "./settings";
import { getUserUsageAnalytics, tehranMidnightUtc } from "./usage";
import type { WalletSummaryDto, WalletTransactionDto } from "./types";

const TX_PAGE_SIZE = 30;

/** نیمه‌شب تهرانِ امروز — مستقل از TZ میزبان (پایدار در docker/dev) */
function startOfToday(): Date {
  return tehranMidnightUtc(1);
}

/**
 * دریافت/ساخت کیف پول — اولین ساخت، «هدیه خوش‌آمد» را هم اتمیک
 * اعمال می‌کند (هم کاربران جدید هم قدیمی‌ها در اولین مراجعه).
 */
export async function ensureWallet(userId: string) {
  const existing = await db.tokenWallet.findUnique({ where: { userId } });
  if (existing) return existing;

  const settings = await getTokenSettings();
  const bonus = settings.enabled ? settings.signupBonus : 0;

  return db.$transaction(async (tx) => {
    // رقابت دو درخواست هم‌زمان روی ساخت کیف پول — upsert ایمن
    const wallet = await tx.tokenWallet.upsert({
      where: { userId },
      create: {
        userId,
        balance: bonus,
        lifetimeGranted: bonus,
      },
      update: {},
    });
    // اگر همین الان ساخته شد و هدیه دارد → ثبت تراکنش هدیه
    if (bonus > 0 && wallet.balance === bonus && wallet.lifetimeGranted === bonus) {
      const dup = await tx.tokenTransaction.findFirst({
        where: { userId, type: "signup_bonus" },
        select: { id: true },
      });
      if (!dup) {
        await tx.tokenTransaction.create({
          data: {
            walletId: wallet.id,
            userId,
            type: "signup_bonus",
            amount: bonus,
            balanceAfter: bonus,
            note: "هدیه خوش‌آمدگویی شهریار",
          },
        });
      }
    }
    return wallet;
  });
}

export interface GrantInput {
  userId: string;
  amount: number; // علامت‌دار
  // «daily_bonus» عمداً در این اتحاد نیست — پاداش روزانه فقط از مسیر
  // claimDailyBonus (تراکنش اتمیک + تصاحب شرطیِ روز) اعمال می‌شود تا
  // هیچ مسیری نتواند بدون تصاحب روز، اعطای تکراری ثبت کند.
  type: "purchase" | "admin_grant" | "admin_deduct" | "refund" | "economy_upgrade";
  feature?: string | null;
  refId?: string | null;
  note?: string | null;
}

/** افزایش/کاهش مدیریتی یا اعتبار خرید — اتمیک با ثبت تراکنش */
export async function applyGrant(input: GrantInput): Promise<{ balance: number }> {
  const amount = Math.round(input.amount);
  if (amount === 0) throw new Error("مقدار توکن نمی‌تواند صفر باشد");

  const wallet = await ensureWallet(input.userId);

  // آمار مادام‌العمر — فقط نوع درست شمرده می‌شود:
  //  • هدیه‌ها (پاداش روزانه/مدیریتی/ارتقا) → lifetimeGranted
  //  • خرید → lifetimePurchased (خرید «هدیه» نیست!)
  //  • بازگشت توکن → کاهش lifetimeSpent (مصرف قبلی جبران می‌شود)
  //  • کسر مدیریتی «مصرف AI» نیست → lifetimeSpent دست نمی‌خورد
  const isGift =
    amount > 0 &&
    (input.type === "admin_grant" || input.type === "economy_upgrade");
  const isRefund = amount > 0 && input.type === "refund";

  const result = await db.$transaction(async (tx) => {
    const w = await tx.tokenWallet.update({
      where: { userId: input.userId },
      data: {
        balance: { increment: amount },
        lifetimeGranted: isGift ? { increment: amount } : undefined,
        lifetimePurchased: input.type === "purchase" && amount > 0 ? { increment: amount } : undefined,
        lifetimeSpent: isRefund ? { decrement: amount } : undefined,
      },
    });
    await tx.tokenTransaction.create({
      data: {
        walletId: w.id,
        userId: input.userId,
        type: input.type,
        amount,
        balanceAfter: w.balance,
        feature: input.feature ?? null,
        refId: input.refId ?? null,
        note: input.note ?? null,
      },
    });
    return w;
  });

  return { balance: result.balance };
}

/** آیا پاداش روزانه امروز دریافت شده؟ */
export async function isDailyBonusAvailable(userId: string): Promise<boolean> {
  const wallet = await ensureWallet(userId);
  if (!wallet.lastDailyBonusAt) return true;
  return wallet.lastDailyBonusAt < startOfToday();
}

/**
 * خطاهای گذرای قفلِ نویس/بارِ هم‌زمان SQLite — کدها: P2034 (تداخل
 * نوشتن)، P2028 (انقضای تراکنش تعاملی زیر بار)، P2024 (خستگی pool)
 * و پیام‌های «database is locked»/«Socket timeout». retry امن است چون
 * کل عملیات یا کامل rollback شده (تصاحب روز هم برمی‌گردد) یا commit
 * شده و تلاش بعدی شرطِ «امروز» را برآورده نمی‌کند → granted: 0
 * (idempotent).
 */
function isTransientWriteConflict(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code === "P2034") return true; // write conflict / deadlock — قابل تلاش مجدد
  if (e?.code === "P2028") return true; // انقضای تراکنش تعاملی زیر بار — retry ایمن است
  if (e?.code === "P2024") return true; // خستگی موقت pool اتصال — گذرا
  const msg = (e?.message || "").toLowerCase();
  return (
    msg.includes("database is locked") ||
    msg.includes("sqlite_busy") ||
    msg.includes("socket timeout") || // انتظار روی قفل نویسِ SQLite
    msg.includes("write conflict") ||
    msg.includes("deadlock")
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── صفِ درون‌پردازه‌ایِ پاداش روزانه (per-user) ───
// SQLite فقط یک نویسنده‌ی هم‌زمان دارد؛ تراکنش‌های موازیِ «یک کاربر»
// (دابل‌کلیک/ضرب‌های پشت‌سرهم) بدون هماهنگی روی قفل نویس گره می‌خورند
// و به Socket timeout های چندثانیه‌ای می‌انجامند. این صف ادعا‌های
// همان کاربر را سریال می‌کند تا بازنده‌ها به‌جای انتظار روی قفل،
// سریع «قبلاً دریافت کرده‌اید» بگیرند (سرور تک‌نمونه‌ای است — صف
// درون‌پردازه‌ای همان‌جا که قفل SQLite رقابت ایجاد می‌کند، نقش‌آفرین است).
const dailyBonusLocks = new Map<string, Promise<unknown>>();

async function withDailyBonusLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = dailyBonusLocks.get(userId) ?? Promise.resolve();
  // حتی شکستِ درخواست قبلی نباید صف را بشکند → fn در هر دو حالت اجرا می‌شود
  const run = prev.then(fn, fn);
  dailyBonusLocks.set(userId, run);
  try {
    // await واقعی لازم است تا finally پس از پایان کار اجرا شود (نه پیش از آن)
    return await run;
  } finally {
    if (dailyBonusLocks.get(userId) === run) dailyBonusLocks.delete(userId);
  }
}

/**
 * دریافت پاداش روزانه — «یک» تراکنشِ اتمیک کامل:
 *  ۱) تصاحبِ شرطیِ امروز (lastDailyBonusAt) + افزایش موجودی و آمار
 *     هدیه‌ها در «یک» نوشتنِ شرطی — در درخواست‌های هم‌زمان فقط نخستین
 *     درخواستِ commit‌شده شرط را برآورده می‌کند → دریافت چندباره ناممکن است.
 *  ۲) ثبت رکورد تراکنش در همان تراکنش دیتابیس.
 * شکست در هر مرحله → rollback کامل (حتی تصاحب امروز) → کاربر می‌تواند
 * بلافاصله دوباره تلاش کند. وجود کیف پول هم پیش از عملیات تضمین می‌شود.
 */
export async function claimDailyBonus(userId: string): Promise<{ granted: number; balance: number }> {
  // صفِ per-user: درخواست‌های هم‌زمانِ همین کاربر سریال می‌شوند تا
  // تراکنش‌های موازی روی قفل نویسِ SQLite گره نخورند (توضیح بالا)
  return withDailyBonusLock(userId, async () => {
    // وجود کیف پول پیش از عملیات — ساختِ idempotent و رقابت‌ایمن
    // (هدیه خوش‌آمد فقط در اولین ساختِ واقعی اعمال می‌شود)
    const wallet = await ensureWallet(userId);

    const settings = await getTokenSettings();
    const amount = settings.enabled ? Math.round(settings.dailyBonus) : 0;
    if (amount <= 0) return { granted: 0, balance: wallet.balance };

    const today = startOfToday();
    const now = new Date();

    // retry محدود برای خطاهای گذرای قفلِ نویس (SQLite بدون WAL) — امن است
    // چون عملیات شرطی/idempotent است (توضیح در isTransientWriteConflict)
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; ; attempt++) {
      try {
        return await db.$transaction(async (tx) => {
          // ۱) تصاحب امروز + افزایش موجودی/آمار در «یک» نوشتنِ شرطی واحد —
          //    فقط اگر امروز هنوز دریافت نشده باشد این ردیف تغییر می‌کند
          const claim = await tx.tokenWallet.updateMany({
            where: {
              userId,
              OR: [{ lastDailyBonusAt: null }, { lastDailyBonusAt: { lt: today } }],
            },
            data: {
              lastDailyBonusAt: now,
              balance: { increment: amount },
              lifetimeGranted: { increment: amount },
            },
          });
          if (claim.count !== 1) {
            // امروز قبلاً دریافت شده یا رقابت با درخواست موازی باخته شد —
            // هیچ ردیفی تغییر نکرد؛ موجودی لحظه‌ای برای پاسخ خوانده می‌شود
            const current = await tx.tokenWallet.findUnique({ where: { userId } });
            return { granted: 0, balance: current?.balance ?? wallet.balance };
          }

          // ۲) موجودی جدید در همان تراکنش (نمای خودِ تراکنش)
          const updated = await tx.tokenWallet.findUnique({ where: { userId } });
          if (!updated) {
            // کیف پول میان‌عملیات حذف شده — شکست → rollback کامل
            throw new Error("کیف پول کاربر پیش از ثبت پاداش حذف شد");
          }

          // ۳) رکورد تراکنش — شکست در این مرحله «همه‌ی» تغییرات (از جمله
          //    تصاحب امروز) را برمی‌گرداند → کاربر می‌تواند دوباره تلاش کند
          await tx.tokenTransaction.create({
            data: {
              walletId: updated.id,
              userId,
              type: "daily_bonus",
              amount,
              balanceAfter: updated.balance,
              note: "پاداش روزانه حضور",
            },
          });

          return { granted: amount, balance: updated.balance };
        });
      } catch (err) {
        if (attempt < MAX_ATTEMPTS && isTransientWriteConflict(err)) {
          await sleep(60 * attempt); // عقب‌نشینی کوتاه پیش از تلاش مجدد
          continue;
        }
        throw err;
      }
    }
  });
}

/** خلاصه کامل کیف پول برای UI کاربر — موجودی، قیمت‌گذاری، تحلیل مصرف و دفتر */
export async function getWalletSummary(userId: string): Promise<WalletSummaryDto> {
  const settings = await getTokenSettings();
  const [wallet, bonusAvailable, txs, analytics] = await Promise.all([
    ensureWallet(userId),
    isDailyBonusAvailable(userId),
    db.tokenTransaction.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: TX_PAGE_SIZE,
    }),
    getUserUsageAnalytics(userId, 30),
  ]);

  const transactions: WalletTransactionDto[] = txs.map((t) => ({
    id: t.id,
    type: t.type,
    amount: t.amount,
    balanceAfter: t.balanceAfter,
    feature: t.feature,
    note: t.note,
    createdAt: t.createdAt.toISOString(),
  }));

  // مصرف امروز/۷روز از سری روزانه‌ی تحلیل (بدون کوئری اضافه)
  const daily = analytics.daily;
  const spentToday = daily.length > 0 ? (daily[daily.length - 1]?.tokens ?? 0) : 0;
  const spent7d = daily.slice(-7).reduce((s, d) => s + d.tokens, 0);

  return {
    balance: wallet.balance,
    lifetimeGranted: wallet.lifetimeGranted,
    lifetimePurchased: wallet.lifetimePurchased,
    lifetimeSpent: wallet.lifetimeSpent,
    dailyBonusAvailable: bonusAvailable && settings.dailyBonus > 0,
    dailyBonusAmount: settings.dailyBonus,
    pricing: {
      pricePerMillion: settings.pricePerMillion,
      minChargeTokens: settings.minChargeTokens,
      maxChargeTokens: settings.maxChargeTokens,
      imageGenTokens: settings.imageGenTokens,
    },
    spentToday,
    spent7d,
    spent30d: analytics.totalTokens,
    analytics,
    transactions,
  };
}
