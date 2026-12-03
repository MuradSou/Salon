# دليل النسخة 3: جدول 40 دقيقة + Swish + الإلغاء الذاتي + "لم يحضر" + لوحة المؤسس

اتبع الخطوات بالترتيب. المدة التقريبية 30 دقيقة.

---

## ما الجديد؟

**للزبون (`/`):**
- جدول مواعيد لكل يوم من **11:00 إلى 18:00**، كل موعد مدته **40 دقيقة**: 11:00، 11:40، 12:20، 13:00 … 17:00.
- المربع **الأبيض** يعني أن الوقت متاح. المربع **الأخضر "Upptagen"** يعني أنه محجوز، ولا يظهر اسم أي زبون للعامة (GDPR). المربع الرمادي يعني وقتاً فات أو أغلقه الحلاق.
- الأيام المغلقة يظهر عليها 🔒 ولا يمكن الضغط عليها.
- خياران للدفع: **Betala nu med Swish** (يظهر رقم Swish والمبلغ ورمز الحجز، ثم زر "Jag har betalat") أو **Betala på salongen**.
- في رسالة التأكيد رابط خاص بالزبون، يستطيع منه **إلغاء موعده أو تغييره حتى 24 ساعة قبل الموعد**. إذا بقي أقل من 24 ساعة يظهر له "اتصل بالصالون".
- زر كبير **"Boka i Bokadirekt"**: عند الضغط تصلك رسالة SMS، ثم ينتقل الزبون إلى صفحتك على Bokadirekt.
- نص الموافقة صار يذكر شرط الإلغاء قبل 24 ساعة وغرامة 50% عند عدم الحضور، وهذا ضروري حتى تكون الغرامة قانونية.

**لك كصاحب الصالون (`/admin`):**
- **جدول اليوم** صار قائمة بكل الأوقات. في كل وقت محجوز تجد الاسم والرقم والخدمة وحالة الدفع.
- رسالة SMS على جوالك مع **كل حجز جديد** (التاريخ بصيغة DD/MM/YYYY، والوقت، والخدمة، واسم الزبون)، وأيضاً عند إلغاء زبون أو تغييره لموعده، وعند ضغطه "Jag har betalat".
- **🔒 Stäng dagen** لإغلاق يوم كامل (عطلة أو إجازة)، و **🔓 Öppna dagen** لفتحه مرة أخرى.
- بجانب كل وقت فارغ زران: **+ Drop-in** (زبون دخل بدون موعد، فيصير الوقت أخضر "Upptagen" للعامة) و **Blockera** (لإغلاق هذا الوقت فقط). وزر **Gör ledig** يعيد الوقت متاحاً.
- **Ej dykt upp**: يظهر بعد أن يبدأ وقت الموعد. عند الضغط يُلغى الموعد وتصل للزبون رسالة بغرامة **50%** من السعر، مع رقم Swish ومرجع الدفع (`NS` + رمز الحجز). بعد أن يدفع اضغط **Avgift betald**.
- **✓ Swish mottagen**: بعد أن ترى المبلغ في تطبيق Swish، اضغطه لتأكيد الدفع.
- **Avboka**: إلغاء أي حجز. إذا كان الزبون قد دفع بـ Swish يذكّرك النظام بإرجاع المبلغ.
- زر **Klar & +1 stämpel** باقٍ كما هو، وصار يعلّم الحجز المدفوع في الصالون كـ "مدفوع".

**لك كمؤسس (`/founder`):**
- صفحة منفصلة بكلمة سر خاصة بك، ولا يستطيع صاحب الصالون فتحها بكلمة سره.
- تعرض أرقام اليوم، والشهر (مع جدول لكل يوم)، والمجموع منذ البداية: عدد الحجوزات المكتملة، والإيراد الإجمالي، و **ربحك 10%** مميزاً باللون الذهبي.
- يُحسب فقط الحجز الذي تم عبر الموقع **وضغط عليه الحلاق "Klar"**. لا تُحسب الحجوزات الملغاة ولا "Ej dykt upp" ولا الـ Drop-in.

---

## الخطوة 1: قاعدة البيانات (Supabase)

1. Supabase ← مشروعك ← **SQL Editor** ← **New query**.
2. **إذا لم تشغّل ملف النسخة 2 من قبل** (`upgrade-booking.sql`)، شغّله أولاً.
3. افتح `upgrade-v3.sql`، وانسخ **كل** محتواه والصقه، ثم اضغط **Run**. يجب أن تظهر رسالة `Success`.
4. للتأكد: في **Table Editor** ستجد ثلاثة جداول جديدة: `closed_days` و `slot_blocks` و `bokadirekt_clicks`.

> الملف لا يحذف أي بيانات، ويمكن تشغيله أكثر من مرة بأمان.

---

## الخطوة 2: رفع الملفات إلى GitHub

1. فك ضغط `loyalty-mvp-v3.zip`.
2. GitHub ← المستودع ← **Add file** ← **Upload files**.
3. افتح مجلد `loyalty-mvp`، وحدد **كل محتوياته**، واسحبها إلى الصفحة.
4. اكتب `Version 3` ثم اضغط **Commit changes**.

الكود الكامل لكل ملف جديد أو معدّل، مع مساره، موجود في `ALL-CODE-V3.md` إذا أردت النسخ ملفاً ملفاً.

**ملفات جديدة:** `lib/schedule.js`، `lib/founderAuth.js`، `components/SlotPicker.js`، `components/SwishBox.js`، `components/ManageBooking.js`، `components/FounderLogin.js`، `components/FounderLogout.js`، `app/b/[token]/page.js`، `app/founder/page.js`، `app/api/days/route.js`، `app/api/manage/route.js`، `app/api/bokadirekt/route.js`، `app/api/founder/login/route.js`، `app/api/founder/logout/route.js`، `app/api/admin/day/route.js`، `app/api/admin/slot/route.js`، `app/api/admin/appointments/no-show/route.js`، `app/api/admin/appointments/payment/route.js`، `supabase/upgrade-v3.sql`.

**ملفات معدّلة:** `lib/booking.js`، `lib/sms.js`، `lib/i18n.js`، `components/BookingForm.js`، `components/HomeTabs.js`، `components/AdminDashboard.js`، `app/page.js`، `app/api/book/route.js`، `app/api/slots/route.js`، `app/api/admin/appointments/route.js`، `app/api/admin/appointments/cancel/route.js`، `.env.example`، `README.md`.

---

## الخطوة 3: متغيرات البيئة الجديدة في Vercel

Vercel ← المشروع ← **Settings** ← **Environment Variables**:

| الاسم | مثال | الوظيفة |
|---|---|---|
| `ADMIN_PHONE_NUMBER` | `+46701234567` | **جوالك**: تصل عليه رسائل الحجوزات الجديدة والإلغاء و Swish و Bokadirekt |
| `SALON_SWISH_NUMBER` | `123 456 78 90` | رقم Swish للصالون. إذا تركته فارغاً يختفي خيار "Betala nu med Swish" |
| `BOKADIREKT_URL` | `https://www.bokadirekt.se/places/...` | رابط صفحتك على Bokadirekt. يحل محل `NEXT_PUBLIC_BOKADIREKT_URL` (الاسم القديم ما زال يعمل) |
| `FOUNDER_PASSWORD` | كلمة سر قوية | لصفحة `/founder`. **يجب أن تختلف** عن `ADMIN_PASSWORD` |
| `FOUNDER_SHARE_PERCENT` | `10` | نسبتك. اختياري، والافتراضي 10 |
| `SALON_PHONE` | `035-123 45 67` | اختياري: رقم الصالون لزر "Ring salongen" في الـ 24 ساعة الأخيرة |

بعدها: **Deployments** ← **Redeploy**.

> ملاحظة: كل حجز جديد يعني رسالتين (واحدة للزبون وواحدة لك)، فتكلفة الـ SMS تتضاعف تقريباً.

---

## الخطوة 4: تغيير الساعات أو المدة أو الأسعار

كلها في `lib/booking.js`:
- `OPENING_HOURS`: ساعات كل يوم. الأحد مغلق أسبوعياً (`null`)، وغيّره إذا أردت.
- `SLOT_MINUTES = 40`: مدة الموعد.
- **قاعدة آخر موعد:** يجب أن **ينتهي** الموعد قبل الإغلاق، لذلك آخر موعد هو **17:00** (وينتهي 17:40). إذا أردت موعداً في 17:40 فاجعل الإغلاق `"18:20"`.
- `SERVICES`: الأسماء والأسعار. كل خدمة تأخذ خانة واحدة من 40 دقيقة.
- `CANCEL_LIMIT_HOURS = 24`: مهلة الإلغاء.

---

## الخطوة 5: التجربة بعد النشر

ابقِ `ELKS_DRY_RUN=yes` أثناء التجربة.

1. من جوالك: احجز موعداً بعد 3 أيام واختر **Swish**. يجب أن ترى رقم Swish والمبلغ والرمز، ثم اضغط "Jag har betalat".
2. افتح `/admin` واذهب لذلك اليوم بالسهم ▶. ستجد الحجز مع شارة "Swish – kontrollera appen". اضغط **✓ Swish mottagen**.
3. افتح رابط "Avboka eller ändra tid"، ثم جرّب **Ändra tid** وبعدها **Avboka tiden**.
4. في `/admin` اضغط **+ Drop-in** على وقت اليوم، ثم افتح الموقع العادي. يجب أن يظهر الوقت أخضر "Upptagen".
5. أغلق يوماً بـ **🔒 Stäng dagen**، ثم تأكد أنه يظهر بقفل عند الزبون.
6. اضغط زر **Boka i Bokadirekt** (وتأكد أن الرسالة ظهرت في 46elks ← Logs).
7. افتح `/founder` وادخل بـ `FOUNDER_PASSWORD`.
8. إذا نجح كل شيء: `ELKS_DRY_RUN=no` ثم **Redeploy**.

---

## ملاحظات مهمة

- **Swish:** النظام لا يتأكد من الدفع آلياً. أنت ترى المبلغ في تطبيق Swish وتضغط "Swish mottagen". الربط الآلي يحتاج **Swish Handel** مع شهادة من البنك، وهذه خطوة لاحقة.
- **غرامة عدم الحضور:** هي طلب دفع عبر SMS، وليست فاتورة رسمية ولا خصماً تلقائياً. إذا لم يدفع الزبون فلا يوجد ما يجبره على ذلك.
- **رسائل Bokadirekt:** يُحفظ كل ضغط في الجدول `bokadirekt_clicks`، لكن الـ SMS يصلك **مرة واحدة كل دقيقتين كحد أقصى**، حتى لا يستهلك شخص يضغط كثيراً (أو برنامج آلي) رصيدك.
- **Bokadirekt و الموقع تقويمان منفصلان:** إذا حجز شخص على Bokadirekt فاضغط **+ Drop-in** على نفس الوقت في `/admin` حتى لا يُحجز مرتين.
- التذكير الآلي (cron) يعمل كما في النسخة 2. خطوة cron-job.org ما زالت صالحة.
