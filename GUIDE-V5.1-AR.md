# النسخة 5.1: زر "Avbryt bokning" في شاشة Swish

## ما الجديد؟
- تحت زر **✓ Jag har betalat** يوجد الآن زر بسيط (نص رمادي) اسمه **Avbryt bokning**.
- عند الضغط:
  - يُلغى الحجز المؤقت (`pending_payment`) فوراً، ويصير الوقت متاحاً مباشرة لأي زبون آخر.
  - **لا تُرسل أي رسالة SMS**، لا للزبون ولا لك، لأن الحجز لم يكتمل أصلاً.
  - يرجع الزبون إلى صفحة الحجز، ويرى رسالة: "Bokningen är avbruten och tiden är ledig igen."
- الزر نفسه يظهر في صفحة "Min bokning" (`/b/xxxxxx`) طالما الحجز ما زال في فترة الـ 10 دقائق.
- الزر يعمل فقط على حجز في حالة `pending_payment`. بعد "Jag har betalat" لا يظهر.
- `vercel.json` بقي كما هو: `0 9 * * *` (مرة يومياً).

## الخطوات
1. **لا يوجد ملف SQL جديد.** إذا شغّلت `upgrade-v5.sql` من قبل فلا تحتاج شيئاً في Supabase.
2. GitHub ← المستودع ← **Add file** ← **Upload files**.
3. اسحب **محتويات** مجلد `changed-files` (المجلدات `app` و`components` و`lib`) إلى الصفحة.
4. اكتب `Version 5.1` ثم اضغط **Commit changes**. سيعيد Vercel النشر تلقائياً.

**الملفات المعدّلة (5):**

| الملف | التغيير |
|---|---|
| `app/api/manage/route.js` | أمر جديد `release`: يلغي الحجز المؤقت بدون SMS |
| `components/SwishBox.js` | زر "Avbryt bokning" |
| `components/BookingForm.js` | الرجوع إلى صفحة الحجز بعد الإلغاء |
| `components/ManageBooking.js` | نفس الزر في صفحة "Min bokning" |
| `lib/i18n.js` | النصوص بالسويدية والإنجليزية |

## التجربة
احجز بـ Swish ← اضغط **Avbryt bokning** ← يجب أن ترجع لصفحة الحجز، والوقت نفسه يظهر أبيض (متاحاً).

## ما الذي تم اختباره؟
البناء نجح بدون أخطاء. جرّبت الزر في المتصفح ببيانات تجريبية: يرجع إلى صفحة الحجز ويرسل الأمر `release`. لم أجرّبه على Supabase الحقيقي بعد.
