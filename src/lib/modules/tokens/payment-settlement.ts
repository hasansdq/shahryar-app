import { db } from "@/lib/db";
import { ensureWallet } from "./service";

interface VerifiedPayment {
  orderId: string;
  authority: string;
  refId?: string | null;
  cardPan?: string | null;
}

// Gateway verification happens before this function; no network calls belong
// inside the transaction. A successful commit records BOTH payment and credit.
export async function settleVerifiedPayment(input: VerifiedPayment) {
  const order = await db.paymentOrder.findUnique({ where: { id: input.orderId } });
  if (!order || order.authority !== input.authority) throw new Error("سفارش پرداخت معتبر نیست");
  if (order.status === "paid") return { credited: false, refId: order.refId };
  if (!Number.isSafeInteger(order.tokens) || order.tokens <= 0) {
    throw new Error("تعداد توکن سفارش معتبر نیست");
  }
  await ensureWallet(order.userId);

  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        // Write first: SQLite serializes competing writers. Failed/canceled
        // callbacks can be retried after the gateway confirms actual payment.
        const claimed = await tx.paymentOrder.updateMany({
          where: {
            id: order.id,
            authority: input.authority,
            status: { in: ["pending", "failed", "canceled"] },
          },
          data: {
            status: "paid",
            refId: input.refId ?? null,
            cardPan: input.cardPan ?? null,
            paidAt: new Date(),
          },
        });
        if (claimed.count !== 1) {
          const current = await tx.paymentOrder.findUnique({ where: { id: order.id } });
          if (current?.status === "paid") return { credited: false, refId: current.refId };
          throw new Error("وضعیت سفارش برای ثبت پرداخت معتبر نیست");
        }
        const wallet = await tx.tokenWallet.update({
          where: { userId: order.userId },
          data: {
            balance: { increment: order.tokens },
            lifetimePurchased: { increment: order.tokens },
          },
        });
        await tx.tokenTransaction.create({
          data: {
            walletId: wallet.id,
            userId: order.userId,
            type: "purchase",
            amount: order.tokens,
            balanceAfter: wallet.balance,
            refId: order.id,
            note: `شارژ ${order.tokens.toLocaleString("fa-IR")} توکن`,
          },
        });
        return { credited: true, refId: input.refId ?? null };
      });
    } catch (error) {
      const e = error as { code?: string; message?: string };
      const transient = ["P2034", "P2028", "P2024"].includes(e.code ?? "") ||
        /database is locked|sqlite_busy|socket timeout|write conflict|deadlock/i.test(e.message ?? "");
      if (!transient || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
}
