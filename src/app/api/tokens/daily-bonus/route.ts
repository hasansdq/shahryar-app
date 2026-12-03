// ═════ دریافت پاداش روزانه — POST /api/tokens/daily-bonus ═════
// هر کاربر یک‌بار در شبانه‌روز؛ idempotent
import { NextRequest } from "next/server";
import { ok, fail, getUser } from "@/lib/core/api";
import { claimDailyBonus, isDailyBonusAvailable } from "@/lib/modules/tokens/service";

export async function POST(req: NextRequest) {
  try {
    const auth = await getUser(req);
    if (!auth) return fail("احراز هویت نشده‌اید", 401);

    const available = await isDailyBonusAvailable(auth.id);
    if (!available) {
      return fail("پاداش روزانه‌ی امروز را قبلاً دریافت کرده‌اید — فردا دوباره سر بزنید", 400);
    }

    const res = await claimDailyBonus(auth.id);
    if (res.granted > 0) return ok(res);

    // اعطا صفر — دو حالت: یا رقابت با درخواست موازی را باخته (آن درخواست
    // زودتر پاداش امروز را گرفت) یا پاداش صفر/غیرفعال است؛ برای پیام درست تشخیص داده می‌شود
    const still = await isDailyBonusAvailable(auth.id);
    if (!still) {
      return fail("پاداش روزانه‌ی امروز را قبلاً دریافت کرده‌اید — فردا دوباره سر بزنید", 400);
    }
    return ok(res); // پاداش صفر/غیرفعال — موفق بدون اعطا
  } catch (err) {
    console.error("[tokens/daily-bonus] خطا:", err);
    // تراکنش اتمیک به‌طور کامل rollback شده — کاربر می‌تواند بلافاصله دوباره تلاش کند
    return fail("ثبت پاداش موقتاً ممکن نشد — لطفاً دوباره تلاش کنید", 500);
  }
}
