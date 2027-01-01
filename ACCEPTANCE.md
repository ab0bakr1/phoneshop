# معايير القبول (SRS 17)

كل معيار مربوط باختبارات باسمها. `apps/api/test/acceptance.spec.ts` يفشل إذا حُذف اختبار مذكور هنا أو تغير اسمه.

| البند | المعيار | الملف | الاختبار |
|---|---|---|---|
| 17.1 | بيع حضوري وإلكتروني عبر SALES واحد | `sales` | sells one device once under concurrent requests |
| 17.1 | بيع حضوري وإلكتروني عبر SALES واحد | `shop` | invoices the price the customer saw, then deducts, collects and warrants |
| 17.2 | منع بيع الوحدة مرتين | `sales` | sells one device once under concurrent requests |
| 17.2 | منع بيع الوحدة مرتين | `shop` | gives the last device and the last piece to one order only |
| 17.3 | منع الرصيد السالب والتكرار | `sales` | never oversells the last piece |
| 17.3 | منع الرصيد السالب والتكرار | `sales` | runs a repeated request once |
| 17.3 | منع الرصيد السالب والتكرار | `repairs` | deducts once per key and never below zero |
| 17.4 | الدفعات الجزئية والتخصيص | `billing` | records a partial cash payment once, with one money movement |
| 17.4 | الدفعات الجزئية والتخصيص | `billing` | never over-allocates under concurrent payments |
| 17.5 | لا اعتماد للتحويل قبل المراجعة | `billing` | counts a transfer only after verification, and only once |
| 17.5 | لا اعتماد للتحويل قبل المراجعة | `shop` | never counts a transfer until an employee verifies it |
| 17.6 | لا عمل قبل الموافقة والفاتورة | `repairs` | blocks repair before approval, then bills once under concurrent approvals |
| 17.6 | لا عمل قبل الموافقة والفاتورة | `software` | quotes straight after intake, blocks work until approval, and bills once |
| 17.7 | دفعات Buyback والموردين الجزئية | `buyback` | never pays more than agreed, even concurrently, and must be unpaid to reverse |
| 17.7 | دفعات Buyback والموردين الجزئية | `finance` | pays once with one outgoing movement, and never over the order under concurrency |
| 17.7 | دفعات Buyback والموردين الجزئية | `reports` | supplier is owed only for what arrived, minus what was paid |
| 17.8 | الحركات الفعلية فقط ولا ورديات | `acceptance` | has no cash shift tables, and money movements come only from a payment or a disbursement |
| 17.8 | الحركات الفعلية فقط ولا ورديات | `finance` | pays once with one outgoing movement |
| 17.9 | الضمانات والمرتجعات والحجوزات وسجل الأسعار | `repairs` | needs passing tests, full payment, then starts the warranty |
| 17.9 | الضمانات والمرتجعات والحجوزات وسجل الأسعار | `returns` | never returns more than was sold, even concurrently, and counts open requests |
| 17.9 | الضمانات والمرتجعات والحجوزات وسجل الأسعار | `shop` | releases an expired order once, and never a confirmed one |
| 17.9 | الضمانات والمرتجعات والحجوزات وسجل الأسعار | `catalog` | records the first price and each real change, with the employee |
| 17.10 | التدقيق والصلاحيات والنسخ والاستعادة | `foundation` | cannot be updated, deleted or truncated |
| 17.10 | التدقيق والصلاحيات والنسخ والاستعادة | `security` | only the listed routes are public |
| 17.10 | التدقيق والصلاحيات والنسخ والاستعادة | `security` | refuses a short secret, and in production an owner role |

## يُتحقق منه على الخادم (لا يغطيه CI)

- 15.1: ‏HTTPS وشهادة صالحة، ولا منفذ مفتوح غير 80 و443.
- 17.10: ‏`deploy/restore-drill.sh` على نسخة فعلية من الخادم، مع فتح مرفق من الحاوية الثانية.
- 17.1 و17.4: بيعة حضورية وطلب إلكتروني تجريبيان من المتصفح والجوال.
