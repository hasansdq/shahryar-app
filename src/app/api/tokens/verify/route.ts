// ═════ بازگشت از درگاه زرین‌پال — GET /api/tokens/verify ═════
// زنجیره: درگاه با Authority و Status برمی‌گردد → تأیید رسمی پرداخت →
// اعتبار اتمیک توکن (فقط یک‌بار، حتی با رفرش هم‌زمان) → ریدایرکت به اپ
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getTokenSettings } from "@/lib/modules/tokens/settings";
import { zarinpalVerify } from "@/lib/modules/tokens/zarinpal";
import { settleVerifiedPayment } from "@/lib/modules/tokens/payment-settlement";
import { logActivity } from "@/lib/core/logger";

/** آدرس ریشه اپ از دید کاربر (پشت پروکسی) برای ریدایرکت نهایی */
function appRootUrl(req: NextRequest): string {
  const h = req.headers;
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() || "https";
  const host = h.get("x-forwarded-host")?.split(",")[0]?.trim() || h.get("host") || new URL(req.url).host;
  return `${proto}://${host}`;
}

export async function GET(req: NextRequest) {
  const root = appRootUrl(req);
  try {
    const url = new URL(req.url);
    const authority = url.searchParams.get("Authority") || url.searchParams.get("authority");
    const status = (url.searchParams.get("Status") || url.searchParams.get("status") || "").toUpperCase();

    if (!authority) {
      return NextResponse.redirect(`${root}/?tokens=failed&reason=noauth`, 302);
    }

    const order = await db.paymentOrder.findUnique({ where: { authority } });
    if (!order) {
      return NextResponse.redirect(`${root}/?tokens=failed&reason=notfound`, 302);
    }

    // یک callback دیررس/تکراری نباید سفارش پرداخت‌شده را لغو کند.
    if (order.status === "paid") {
      return NextResponse.redirect(`${root}/?tokens=paid&ref=${order.refId || ""}`, 302);
    }

    // کاربر در درگاه انصراف داده یا پرداخت ناموفق بوده
    if (status !== "OK") {
      if (order.status === "pending") {
        await db.paymentOrder.updateMany({
          where: { id: order.id, status: "pending" },
          data: { status: "canceled" },
        });
      }
      return NextResponse.redirect(`${root}/?tokens=canceled`, 302);
    }

    // ─── تأیید رسمی نزد زرین‌پال ───
    const settings = await getTokenSettings();
    const verify = await zarinpalVerify({
      config: {
        merchantId: settings.zarinpal.merchantId,
        sandbox: settings.zarinpal.sandbox,
      },
      amountRial: order.priceToman * 10,
      authority,
    });

    if (!verify.ok) {
      // خطای شبکه/درگاه اثبات پرداخت‌نشدن نیست؛ سفارش قابل تلاش مجدد بماند.
      console.error("[tokens/verify] پرداخت ناموفق:", verify.error);
      return NextResponse.redirect(`${root}/?tokens=failed`, 302);
    }

    // ثبت سفارش، افزایش موجودی و دفتر خرید یک‌جا commit/rollback می‌شوند.
    const settled = await settleVerifiedPayment({
      orderId: order.id,
      authority,
      refId: verify.refId,
      cardPan: verify.cardPan,
    });

    if (settled.credited) await logActivity({
      userId: order.userId,
      action: "tokens.purchase_paid",
      entity: "payment_order",
      entityId: order.id,
      details: {
        tokens: order.tokens,
        priceToman: order.priceToman,
        refId: verify.refId ?? null,
      },
    }).catch((err) => console.error("[tokens/verify] ثبت گزارش پرداخت ناموفق:", err));

    return NextResponse.redirect(`${root}/?tokens=paid&ref=${settled.refId ?? ""}`, 302);
  } catch (err) {
    console.error("[tokens/verify] خطا:", err);
    return NextResponse.redirect(`${root}/?tokens=failed`, 302);
  }
}
