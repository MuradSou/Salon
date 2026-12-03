# دليل النسخة 5: دفع Swish مع "Godkänn" + رسائل SMS قصيرة (رسالة واحدة فقط)

المدة التقريبية: 20 دقيقة. اتبع الخطوات بالترتيب.

---

## ما الجديد؟

### 1) طريقة الدفع بـ Swish الجديدة
1. الزبون يختار **Betala nu med Swish** ويضغط "Boka". يُحجز الوقت له **10 دقائق فقط** (الحالة `pending_payment`). في هذه المرحلة لا تُرسل أي رسالة SMS.
2. يظهر له زر كبير **"Öppna Swish-appen (350 kr)"**. الزر يفتح تطبيق Swish وفيه رقم الصالون والمبلغ ورمز الحجز جاهزة. أزرار النسخ (Kopiera) ما زالت موجودة كاحتياط.
3. يظهر عدّاد تنازلي: "Tiden hålls åt dig i 9:58".
4. عندما يضغط الزبون **"Jag har betalat"** خلال الـ 10 دقائق:
   - تصير الحالة `awaiting_admin_swish`.
   - تصل للزبون رسالة التأكيد.
   - تصلك أنت رسالة "Ny bokning … [Swish - godkänn]".
5. إذا مرّت 10 دقائق ولم يضغط، **يُلغى الحجز تلقائياً** ويرجع الوقت متاحاً، ولا تُرسل أي رسالة.
6. خيار Swish يظهر فقط للمواعيد التي يبقى عليها **ساعة أو أكثر**. للمواعيد الأقرب يختار الزبون "Betala på salongen".

### 2) في صفحة `/admin`
- الحجز الذي ينتظر موافقتك يظهر عليه **"Swish – kontrollera appen & godkänn"** ومعه زران:
  - **✓ Godkänn Swish**: اضغطه بعد أن ترى المبلغ في تطبيق Swish. تصير الحالة `paid`.
  - **Påminn om betalning**: يرسل للزبون رسالة تذكير قصيرة، ويظهر تحت الزر وقت آخر تذكير.
- الحجز الذي لم يُدفع بعد يظهر عليه "Swish – reserverad 10 min" مع الوقت الذي ينتهي فيه.
- **الإلغاء التلقائي:** إذا بقي حجز Swish بدون "Godkänn" حتى **30 دقيقة قبل الموعد**، يُلغى تلقائياً وتصل للزبون رسالة بالإلغاء. **لذلك اضغط "Godkänn Swish" بسرعة بعد كل دفعة.** لإيقاف الإلغاء التلقائي غيّر `UNPAID_CANCEL_MINUTES = 30` إلى `0` في `lib/booking.js`.

### 3) روابط قصيرة
- رابط الزبون صار مثل `…/b/k3m9xq` (6 أحرف) بدل 36 حرفاً.
- **الروابط القديمة الطويلة ما زالت تعمل.**

### 4) كل رسالة SMS = رسالة واحدة (155 حرفاً كحد أقصى)
- كل النصوص صارت في ملف واحد: `lib/smsText.js`.
- لا يُكتب اسم الصالون داخل الرسالة، لأن اسم المرسل (`TREHJARTAN`) يظهر أعلى الرسالة.
- لا إيموجي ولا رموز خاصة. أي إيموجي يكتبه أي شخص يُحذف تلقائياً قبل الإرسال.
- الاسم الطويل يُختصر (أول اسم فقط، 12 حرفاً كحد أقصى).
- **ملاحظة مهمة:** الحروف السويدية **å ä ö** جزء من أبجدية SMS العادية (GSM-7)، فلا تزيد السعر ولا تقسم الرسالة. لهذا كتبت "är bokad" و"Välkommen åter" بالحروف الصحيحة بدلاً من "ar" و"Valkommen ater". إذا أردتها بدون å ä ö فأخبرني.
- اختبرت كل الرسائل (بالسويدية والإنجليزية) باسم طويل جداً فيه إيموجي: كلها أقل من 155 حرفاً.

**أمثلة (كما تصل للزبون):**

```
Hej Ali! Din tid är bokad:
05/12 kl 18:30 (Klippning)

Avboka/ändra (senast 24h innan):
https://boka.trehjartan.se/b/k3m9xq

Avreg: STOP
```
```
Hej Ali! Din tid 05/12 kl 18:30 är avbokad.
Välkommen åter!

Avreg: STOP
```
```
Hej Ali! Uteblivet besök 05/12 kl 18:30.
Avgift: 300 kr. Swisha till 123 456 78 90, märk: NS 7KQ2XD
```
```
Hej Ali! Påminnelse: Swisha 350 kr till 123 456 78 90 (märk: 7KQ2XD) för din tid 05/12 kl 18:30, annars avbokas den 30 min innan.
```

### 5) رسائل SMS لك (صاحب الصالون): نوعان فقط
- حجز جديد: `Ny bokning: Ali Hassan (0701234567) 05/12 kl 18:30 - Klippning [Salong]`
- إلغاء من الزبون: `Avbokning: Ali Hassan (0701234567) 05/12 kl 18:30`. إذا كان قد دفع بـ Swish تُضاف: `- Swish 350 kr, återbetala`.
- **توقفت** رسالة Bokadirekt، ورسالة "Jag har betalat" المنفصلة (صارت جزءاً من رسالة الحجز الجديد)، ورسالة تغيير الموعد. كل ذلك يظهر في `/admin`.
- النقرات على زر Bokadirekt ما زالت تُحسب في الجدول `bokadirekt_clicks`.

### 6) حملات SMS والرسائل اليدوية
- الحد الأقصى صار **143 حرفاً** للنص الذي تكتبه، ثم يُضاف "Avreg: STOP" فيصير المجموع رسالة واحدة. العدّاد في `/admin` يحسب لك.

---

## الخطوة 1: قاعدة البيانات (Supabase)

1. Supabase ← **SQL Editor** ← **New query**.
2. انسخ **كل** محتوى `upgrade-v5.sql`، الصقه، ثم اضغط **Run**. يجب أن تظهر رسالة `Success`.
3. يجب أن تكون قد شغّلت `upgrade-v4.sql` قبله.

> ⚠️ شغّل ملف SQL **قبل** رفع الكود.
> ⚠️ بعد هذه الخطوة **لا تشغّل `upgrade-v3.sql` مرة أخرى**، لأنه يعيد أسماء حالات الدفع القديمة.
> الملف لا يحذف أي بيانات. الحجوزات القديمة تتحول تلقائياً للأسماء الجديدة، وتأخذ كل واحدة رمزاً قصيراً.

---

## الخطوة 2: رفع الملفات إلى GitHub

1. افتح مجلد `changed-files` في مجلد النسخة 5.
2. GitHub ← المستودع ← **Add file** ← **Upload files**.
3. اسحب **كل محتويات** `changed-files` إلى الصفحة: المجلدات `app` و`components` و`lib` و`supabase`، والملفات `vercel.json` و`README.md` و`.env.example`.
4. اكتب `Version 5` ثم اضغط **Commit changes**.

للنسخ ملفاً ملفاً: كل ملف كامل مع مساره موجود في `ALL-CODE-V5.md`.

**ملفات جديدة (5):** `lib/gsm.js`، `lib/smsText.js`، `lib/swish.js`، `app/api/admin/appointments/remind/route.js`، `supabase/upgrade-v5.sql`.

**ملفات معدّلة (23):** `lib/booking.js`، `lib/i18n.js`، `lib/sms.js`، `lib/schedule.js`، `lib/cardLink.js`، `lib/visitSms.js`، `components/SwishBox.js`، `components/BookingForm.js`، `components/ManageBooking.js`، `components/AdminDashboard.js`، `app/b/[token]/page.js`، `app/api/book/route.js`، `app/api/manage/route.js`، `app/api/bokadirekt/route.js`، `app/api/register/route.js`، `app/api/cron/reminders/route.js`، `app/api/admin/campaign/route.js`، `app/api/admin/send-sms/route.js`، `app/api/admin/appointments/cancel/route.js`، `app/api/admin/appointments/no-show/route.js`، `app/api/admin/appointments/payment/route.js`، `vercel.json`، `README.md`، `.env.example`.

---

## الخطوة 3: Vercel

Vercel ← المشروع ← **Settings** ← **Environment Variables**:

| الاسم | ما المطلوب |
|---|---|
| `ELKS_SENDER` | `TREHJARTAN` (اسم المرسل الذي يظهر أعلى الرسالة، 11 حرفاً كحد أقصى) |
| `NEXT_PUBLIC_SITE_URL` | **اجعله قصيراً** (50 حرفاً كحد أقصى)، لأنه يدخل في كل رابط SMS. الأفضل نطاقك الخاص، مثل `https://boka.trehjartan.se`. رابط Vercel الطويل جداً قد يجعل بعض الرسائل تتجاوز 155 حرفاً |
| `SALON_SWISH_NUMBER` | كما هو. يجب أن يكون موجوداً حتى يظهر خيار Swish |

لا توجد متغيرات جديدة إلزامية. بعد الـ Commit يعيد Vercel النشر تلقائياً.

**Cron:** الملف `vercel.json` صار `0 9 * * *` (مرة يومياً، مناسب لخطة Hobby). تذكيرات الساعتين قبل الموعد تحتاج تشغيلاً كل ساعة، فإذا كنت تستخدم cron-job.org كما في الدليل السابق فاتركه كما هو. الإلغاء التلقائي لا يحتاج Cron، لأنه يعمل كلما فُتحت صفحة الحجز أو `/admin` (و`/admin` تتحدث كل دقيقة وهي مفتوحة).

---

## الخطوة 4: التجربة (10 دقائق)

1. ضع `ELKS_DRY_RUN=yes` في Vercel إذا أردت التجربة بدون رسائل حقيقية.
2. احجز موعداً لنفسك بعد ساعتين أو أكثر واختر **Betala nu med Swish**. يجب أن يظهر العدّاد وزر "Öppna Swish-appen".
3. **على جوالك:** اضغط "Öppna Swish-appen". يجب أن يفتح Swish والرقم والمبلغ والرسالة جاهزة. ⚠️ هذا الرابط (`app.swish.nu`) غير موثّق رسمياً من Swish للأرقام العادية وأرقام 123، فجرّبه مرة بنفسك. إذا لم يعمل فأخبرني، وأزرار النسخ تعمل دائماً.
4. اضغط "Jag har betalat". في `/admin` يجب أن يظهر الحجز مع زري **Godkänn Swish** و**Påminn om betalning**.
5. احجز موعداً آخر بـ Swish ولا تضغط "Jag har betalat". بعد 10 دقائق يجب أن يرجع الوقت أبيض (متاحاً).
6. افتح رابط الحجز من رسالة SMS وتأكد أنه قصير (`/b/xxxxxx`).

---

## ما الذي تم اختباره؟
- البناء (`next build`) نجح بدون أخطاء.
- ملف SQL شُغّل على PostgreSQL 16 محلية فوق النسخ 1 إلى 4، مرتين. نجحت فيه: الحجز المؤقت 10 دقائق، والإفراج عن الوقت بعد انتهائه، و"Jag har betalat" قبل وبعد انتهاء الوقت، والإلغاء التلقائي قبل 30 دقيقة (ولا يلغي موعداً بدأ فعلاً)، والرموز القصيرة.
- كل رسائل SMS (26 نوعاً) اختُبرت باسم طويل فيه إيموجي وروابط حتى 53 حرفاً: كلها رسالة واحدة.
- صفحة الحجز وصفحة "Min bokning" و`/admin` فُتحت في المتصفح ببيانات تجريبية (الصور في `screenshots`).
- **لم يُختبر بعد** على Supabase و46elks وVercel الحقيقية، ولا زر فتح تطبيق Swish على جوال حقيقي.
