#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
# شهریار — backup.sh (بکاپ کامل دیتابیس + رسانه‌ها)
# ═══════════════════════════════════════════════════════════════
# اجرا از ریشه‌ی پروژه یا هر جا:  bash docker/backup.sh [برچسب]
#
# خروجی در پوشه‌ی backups/ کنار پروژه:
#   • backups/db-<ts>[-برچسب].db        → اسنپ‌شات سازگار SQLite
#     (VACUUM INTO از داخل کانتینرِ در حال اجرا — بدون توقف سرویس)
#   • backups/media-<ts>[-برچسب].tar.gz → آرشیو رسانه‌های کاربران
#
# قرارداد کد خروج (deploy.sh به آن تکیه می‌کند):
#   0   = بکاپ موفق، یا «چیزی برای بکاپ نبود» (نصب تازه / رسانهٔ
#         خالی طبیعی است و خطا نیست) → دیپلوی ادامه می‌یابد
#   ≠0  = شکست واقعی (اسنپ‌شات دیتابیس یا آرشیو رسانه نتوانست
#         ذخیره شود / وضعیت بکاپ نامشخص است) → دیپلوی متوقف می‌شود
#
# بازیابی (DOCKER-DEPLOY.md §بازیابی):
#   docker compose stop app
#   cp backups/db-XXXX.db docker-data/custom.db
#   tar xzf backups/media-XXXX.tar.gz -C docker-data
#   docker compose start app
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

# ─── برچسب: ایمن‌سازی برای استفاده در نام فایل ───
# فاصله/Whitespace و «/» در برچسب، نام فایل را می‌شکنند (cp در
# SUFFIX و پاک‌سازی نگهداری با xargs). حذف و سقف ۴۰ کاراکتر.
LABEL="$(printf '%s' "${1:-}" | tr -d '/[:space:]' | cut -c1-40)"
TS="$(date +%Y%m%d-%H%M%S)"
SUFFIX=""
[ -n "$LABEL" ] && SUFFIX="-${LABEL}"

mkdir -p backups docker-data/backups

# ─── Compose با env-file صحیح ───
# همان قاعده‌ی deploy.sh: بدون --env-file، متغیرهای .env.docker
# (APP_PORT/APP_BIND) در جایگذاری compose نادیده گرفته می‌شوند.
COMPOSE="docker compose"
if [ -f .env.docker ]; then
  COMPOSE="docker compose --env-file .env.docker"
fi

# ─── ۱) اسنپ‌شات سازگار دیتابیس (VACUUM INTO) ───
DB_TARGET="backups/db-${TS}${SUFFIX}.db"
DB_DONE=0
RUNNING_APP="$($COMPOSE ps --status running -q app)" || {
  echo "✗ بررسی وضعیت Docker ناموفق بود؛ بکاپ و دیپلوی متوقف شد." >&2
  exit 1
}
if [ -n "$RUNNING_APP" ]; then
  echo "🗄  اسنپ‌شات دیتابیس (بدون توقف سرویس)…"
  $COMPOSE exec -T app node /app/scripts/docker-backup.mjs "${DB_TARGET}"
  # فایل داخل volume ساخته شده — به پوشه‌ی backups کنار پروژه هم کپی کن
  if [ -f "docker-data/${DB_TARGET}" ]; then
    cp "docker-data/${DB_TARGET}" "${DB_TARGET}"
    DB_DONE=1
  else
    # exec «موفق» بود اما فایل روی میزبان دیده نمی‌شود → نگاشت volume
    # یا مسیر داده مشکل دارد؛ وضعیت بکاپ نامشخص است و ادامه‌ی دیپلوی
    # (تغییر اسکیما) بدون تور ایمنی، خطرناک است → توقف صریح.
    echo "✗ اسنپ‌شات در docker-data/${DB_TARGET} دیده نمی‌شود —" >&2
    echo "  نگاشت volume ./docker-data:/app/data را بررسی کنید (docker-compose.yml)." >&2
    exit 1
  fi
else
  # کانتینر متوقف: اسنپ‌شات SQLite با ایمیج موجود؛ کپی خام ممکن است WAL را جا بگذارد.
  if [ -f docker-data/custom.db ]; then
    echo "🗄  کانتینر متوقف است — ساخت اسنپ‌شات با کانتینر موقت…"
    $COMPOSE run --rm --no-deps --no-build --entrypoint node app /app/scripts/docker-backup.mjs "${DB_TARGET}"
    if [ ! -s "docker-data/${DB_TARGET}" ]; then
      echo "✗ فایل اسنپ‌شات دیتابیس ساخته نشد؛ دیپلوی متوقف شد." >&2
      exit 1
    fi
    cp "docker-data/${DB_TARGET}" "${DB_TARGET}"
    DB_DONE=1
  else
    echo "⚠ دیتابیس موجود نیست — از بکاپ دیتابیس صرف‌نظر شد"
  fi
fi

# ─── ۲) آرشیو رسانه‌ها ───
MEDIA_TARGET="backups/media-${TS}${SUFFIX}.tar.gz"
MEDIA_DONE=0
if [ -d docker-data/media ] && [ -n "$(ls -A docker-data/media 2>/dev/null)" ]; then
  echo "🖼  آرشیو رسانه‌ها…"
  tar czf "${MEDIA_TARGET}" -C docker-data media
  MEDIA_DONE=1
else
  echo "⚠ پوشه‌ی media خالی/ناموجود است — از آرشیو رسانه صرف‌نظر شد"
  echo "  (طبیعی است اگر هنوز رسانه‌ای آپلود نشده باشد — خطا نیست)"
fi

echo "──────────────────────────────────────────"
if [ "$DB_DONE" = "1" ] || [ "$MEDIA_DONE" = "1" ]; then
  echo "✅ بکاپ کامل شد:"
  [ "$DB_DONE" = "1" ]   && echo "   • ${DB_TARGET}   ($(du -h "${DB_TARGET}" | cut -f1))"
  [ "$MEDIA_DONE" = "1" ] && echo "   • ${MEDIA_TARGET} ($(du -h "${MEDIA_TARGET}" | cut -f1))"
else
  echo "ℹ چیزی برای بکاپ وجود نداشت — خطایی رخ نداده است"
fi
echo "──────────────────────────────────────────"

# ─── ۳) نگهداری: فقط ۲۰ نسخه‌ی آخر هر نوع، در هر دو مکان ───
# ⚠️ چرا تابع؟ اگر فایلی از یک نوع وجود نداشته باشد (مثلاً هنوز
# رسانه‌ای آپلود نشده)، glob باز نمی‌شود، ls رشته‌ی خام را می‌گیرد
# و با کد ۲ خارج می‌شود → با set -euo pipefail کل بکاپ «ناموفق»
# اعلام و دیپلوی متوقف می‌شد — با وجود ذخیره‌ی موفق دیتابیس.
# (توجه: «2>/dev/null» فقط پیام را جمع می‌کند، کد خروج را نه؛
# حتی pipefail آن را از میان لوله عبور می‌دهد.)
# پاک‌سازی نگهداری best-effort است: هرگز نباید بکاپِ موفقِ انجام‌شده
# را ناموفق اعلام کند. docker-data/backups (داخل Volume) هم بدون
# این، بی‌نهایت رشد می‌کرد و در بلندمدت دیسک سرور را پر می‌کرد.
prune_backups() {
  # $1 = الگوی glob — هیچ فایلی match نشد → کاری نکن، خروج 0
  local found
  found="$(ls -1t $1 2>/dev/null || true)"
  [ -z "$found" ] && return 0
  printf '%s\n' "$found" | tail -n +21 | xargs -r rm -f || true
  return 0
}
prune_backups 'backups/db-*.db'
prune_backups 'backups/media-*.tar.gz'
prune_backups 'docker-data/backups/db-*.db'
