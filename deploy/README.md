# النشر على خادم واحد (الوحدة 16 — SRS 15، 17)

المتطلبات على الخادم: Ubuntu محدّث، وDocker مع Compose، و`age` و`rclone`، واسم نطاق يشير إلى الخادم.

## أول تشغيل

    cp deploy/.env.example deploy/.env && chmod 600 deploy/.env   # املأ القيم
    docker compose -f deploy/compose.yml up -d --build

الترتيب تلقائي: القاعدة، ثم الترحيلات بمالك الجداول، ثم `grants.sql`، ثم seed، ثم API بالمستخدم المقيّد.
بعد أول دخول احذف `ADMIN_PASSWORD` من `.env` وغيّر كلمة مرور المدير.

- أغلق كل المنافذ عدا SSH و80 و443 (جدار مزود الخادم؛ منافذ Docker تتجاوز `ufw`).
- حاوية الملفات وحاوية النسخ خاصتان، ومفتاح كل منهما منفصل.
- تطبيق الجوال: `EXPO_PUBLIC_API_URL=https://<DOMAIN>/api`.

## التحديث

    ./deploy/backup.sh          # بعد تحميل .env كما في سطر cron
    git pull && docker compose -f deploy/compose.yml up -d --build

## النسخ الاحتياطي (يومياً، ويُقبل فقد حتى 24 ساعة)

1. على جهاز **غير** الخادم: `age-keygen -o backup-key.txt`. ضع المفتاح العام في `AGE_RECIPIENT`، واحفظ الخاص في مكانين. ضياعه يعني ضياع النسخ.
2. `rclone config` لإعداد الوجهة.
3. أضف إلى crontab (الساعة 23:00 UTC = ‏2:00 صباحاً بتوقيت عدن)، بعد ضبط توقيت الخادم على UTC:

        0 23 * * * cd /opt/phoneshop/deploy && set -a && . ./.env && set +a && ./backup.sh >> /var/log/phoneshop-backup.log 2>&1

القيم التي فيها مسافات في `.env` توضع بين علامتي تنصيص. اضبط `BACKUP_PING_URL` حتى تُنبَّه عند توقف النسخ.

## اختبار الاستعادة (شهرياً)

على الخادم، مع تمرير المفتاح الخاص مؤقتاً ثم حذفه:

    docker compose -f compose.yml stop api
    set -a && . ./.env && set +a && ./backup.sh && AGE_IDENTITY=/root/backup-key.txt ./restore-drill.sh
    docker compose -f compose.yml start api

## استعادة بعد كارثة

1. شغّل `db` وحده، ثم نزّل النسخة بـ `rclone copyto`.
2. `AGE_IDENTITY=... ./restore.sh <file> phoneshop_new`
3. أوقف API، وأعد تسمية `phoneshop` إلى `phoneshop_old` و`phoneshop_new` إلى `phoneshop` (`ALTER DATABASE ... RENAME TO`).
4. انسخ الملفات من `FILES_BACKUP` إلى `FILES_SOURCE` عند الحاجة، ثم `up -d`.
