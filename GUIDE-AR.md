# دليل التشغيل خطوة بخطوة (بدون خبرة برمجية)

ستحتاج 4 حسابات مجانية أو رخيصة: **GitHub** و **Supabase** و **46elks** و **Vercel**.
الترتيب مهم: قاعدة البيانات أولاً، ثم الرسائل، ثم رفع الكود، ثم النشر.

---

## الخطوة 1: إنشاء قاعدة البيانات في Supabase

1. ادخل إلى https://supabase.com واضغط **Start your project** وسجّل الدخول (يمكنك استخدام حساب GitHub).
2. اضغط **New project**:
   - **Name**: مثلاً `loyalty`
   - **Database Password**: اضغط Generate واحفظها في مكان آمن.
   - **Region**: اختر **North EU (Stockholm)** (مهم لـ GDPR لأن البيانات تبقى داخل السويد/الاتحاد الأوروبي).
3. انتظر دقيقة أو دقيقتين حتى يجهز المشروع.
4. من القائمة اليسرى اختر **SQL Editor** ثم **New query**.
5. افتح ملف `supabase/schema.sql` من المشروع، انسخ **كل** محتواه، والصقه في المربع، ثم اضغط **Run**.
   يجب أن تظهر رسالة `Success. No rows returned`.
6. للتأكد: اذهب إلى **Table Editor** وستجد جدولين: `customers` و `campaigns`.

### احصل على مفتاحي Supabase
اذهب إلى **Project Settings** (رمز الترس) ثم:
- **Data API** (أو **API**): انسخ **Project URL** ← هذا هو `SUPABASE_URL`
- **API Keys**: انسخ المفتاح السري **secret** (يبدأ بـ `sb_secret_...`)، أو في التبويب القديم **Legacy API keys** انسخ **service_role** ← هذا هو `SUPABASE_SERVICE_ROLE_KEY`

> ⚠️ هذا المفتاح السري يعطي صلاحية كاملة على قاعدة البيانات. لا تضعه أبداً في GitHub ولا ترسله لأحد. مكانه الوحيد هو Vercel (الخطوة 4).
> لا تستخدم مفتاح `anon` / `publishable` في هذا المشروع.

---

## الخطوة 2: تجهيز 46elks لإرسال SMS

1. سجّل في https://46elks.com (شركة سويدية، مناسبة للسويد).
2. أضف رصيداً صغيراً (مثلاً 100 كرونة) من **Account > Add credit**.
3. من لوحة التحكم (Dashboard) ستجد **API username** و **API password**:
   - `ELKS_API_USERNAME` = الـ username (يبدأ بحرف u)
   - `ELKS_API_PASSWORD` = الـ password
4. اسم المرسل `ELKS_SENDER`: اسم الصالون كما سيظهر في هاتف الزبون. **حتى 11 حرفاً إنجليزياً/رقماً، يبدأ بحرف، بدون مسافات** (مثلاً `SalongX`).

### وضع التجربة
المتغير `ELKS_DRY_RUN`:
- `yes` = لا تُرسل أي رسالة حقيقية ولا يُخصم أي مبلغ (للتجربة الأولى فقط).
- `no` = إرسال حقيقي. غيّره إلى `no` عندما تريد أن تصل الرسائل فعلاً.

### عن الرد بـ STOP (مهم لـ GDPR)
عندما ترسل باسم نصي مثل `SalongX`، لا يستطيع الزبون الرد على الرسالة. لكي يعمل الإلغاء بالرد STOP تلقائياً:
1. اشترِ رقماً سويدياً من 46elks (**Numbers > Allocate number**، تكلفة شهرية صغيرة).
2. ضع هذا الرقم (مثلاً `+46766...`) في `ELKS_SENDER` بدلاً من الاسم.
3. في إعدادات الرقم في 46elks، ضع في خانة **sms_url**:
   `https://اسم-موقعك.vercel.app/api/sms/incoming?secret=الكلمة-السرية`
   (نفس الكلمة التي تضعها في `ELKS_WEBHOOK_SECRET`).
عندها أي زبون يرد بـ STOP يُحذف من الحملات تلقائياً.
إلى أن تفعل ذلك، إذا طلب منك زبون الإلغاء، افتح Supabase > Table Editor > customers واملأ خانة `unsubscribed_at` بتاريخ اليوم لذلك الزبون.

---

## الخطوة 3: رفع الملفات إلى GitHub (من المتصفح فقط)

1. ادخل إلى https://github.com وسجّل حساباً إذا لم يكن لديك.
2. اضغط زر **+** في أعلى اليمين ثم **New repository**.
   - **Repository name**: `loyalty-mvp`
   - اختر **Private** (خاص) ✅
   - لا تضع علامة على "Add a README".
   - اضغط **Create repository**.
3. فك ضغط ملف `loyalty-mvp.zip` على جهازك (اضغط عليه مرتين على Mac، أو كليك يمين > Extract All على Windows).
4. في صفحة الـ repository الجديدة، اضغط الرابط **uploading an existing file**.
5. افتح مجلد `loyalty-mvp` الذي فككته، **حدد كل ما بداخله** (Ctrl+A أو Cmd+A) واسحبه إلى صفحة GitHub.
   - اسحب **محتويات** المجلد، وليس المجلد نفسه، حتى يكون ملف `package.json` في أول صفحة الـ repository.
   - المجلدات الفرعية (`app`, `components`, `lib`...) تُرفع كما هي عند السحب في Chrome أو Edge أو Safari.
6. انتظر حتى تنتهي كل الملفات من الرفع، ثم اضغط **Commit changes** في الأسفل.
7. تأكد أن الصفحة الرئيسية للـ repository تعرض: `app`, `components`, `lib`, `public`, `supabase`, `package.json`...

> ملاحظة: على Mac، الملفات التي تبدأ بنقطة (`.gitignore`, `.env.example`) مخفية. إذا لم تُرفع، لا مشكلة، المشروع يعمل بدونها.
> لا ترفع أبداً ملفاً اسمه `.env` فيه مفاتيح حقيقية.

---

## الخطوة 4: النشر على Vercel ووضع المفاتيح

1. ادخل إلى https://vercel.com واضغط **Sign Up** واختر **Continue with GitHub**.
2. اضغط **Add New… > Project**.
3. ستظهر قائمة مشاريع GitHub. إذا لم يظهر `loyalty-mvp` اضغط **Adjust GitHub App Permissions** واسمح لـ Vercel برؤيته. ثم اضغط **Import** بجانبه.
4. **Framework Preset** سيكون `Next.js` تلقائياً. لا تغيّر شيئاً آخر.
5. افتح قسم **Environment Variables** وأضف المتغيرات التالية واحداً واحداً (Key في الخانة اليسرى، Value في اليمنى):

| Key | Value (القيمة) |
|---|---|
| `SUPABASE_URL` | Project URL من Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | المفتاح السري من Supabase |
| `ELKS_API_USERNAME` | من 46elks |
| `ELKS_API_PASSWORD` | من 46elks |
| `ELKS_SENDER` | مثلاً `SalongX` |
| `ELKS_DRY_RUN` | `yes` للتجربة، ثم `no` للإرسال الحقيقي |
| `ELKS_WEBHOOK_SECRET` | أي كلمة عشوائية طويلة |
| `NEXT_PUBLIC_GOOGLE_REVIEW_URL` | (اختياري) رابط تقييم الصالون على جوجل، يُضاف لنهاية رسالة كل زيارة |
| `ADMIN_PASSWORD` | كلمة مرور قوية للوحة الحلاق |
| `NEXT_PUBLIC_SALON_NAME` | اسم الصالون مثلاً `Salong X` |
| `NEXT_PUBLIC_SITE_URL` | اتركه الآن `https://example.com` وسنصححه بعد قليل |

   💡 طريقة أسرع: انسخ محتوى ملف `.env.example` بعد تعديل القيم، والصقه دفعة واحدة في أول خانة Key، وVercel يقسمها تلقائياً.

6. اضغط **Deploy** وانتظر دقيقة. ستظهر رسالة تهنئة ورابط الموقع، مثل `https://loyalty-mvp-abc.vercel.app`.
7. **صحّح رابط الموقع**: اذهب إلى المشروع في Vercel > **Settings > Environment Variables**، عدّل `NEXT_PUBLIC_SITE_URL` وضع فيه رابط موقعك الحقيقي (بدون / في النهاية) واحفظ.
8. اذهب إلى **Deployments**، اضغط على الثلاث نقاط `⋯` بجانب آخر نشر، واختر **Redeploy**.
   > أي تغيير على المتغيرات لا يعمل إلا بعد Redeploy.

---

## الخطوة 5: التجربة

1. افتح رابط موقعك على الهاتف، سجّل نفسك برقمك.
2. افتح Supabase > Table Editor > customers وستجد اسمك برصيد 1.
3. افتح `https://موقعك/admin`، أدخل `ADMIN_PASSWORD`، ابحث برقمك، واضغط **+1 besök**.
4. عندما يعمل كل شيء: غيّر `ELKS_DRY_RUN` إلى `no` في Vercel، ثم Redeploy، وجرّب مرة ثانية برقم جديد لتصلك الرسالة فعلاً.

### رمز QR للصالون
أنشئ رمز QR مجاني (مثلاً من https://www.qr-code-generator.com) يشير إلى رابط موقعك، واطبعه على طاولة الاستقبال أو المرآة.

### تغيير الشعار
استبدل الملف `public/logo.svg` بشعار الصالون (بنفس الاسم) عبر GitHub: افتح المجلد `public` > **Add file > Upload files**. Vercel ينشر التحديث تلقائياً خلال دقيقة.

---

## كيف يعمل نظام النقاط
- التسجيل = ختم 1 من 5 + كود VIP20 بخصم 20%.
- كل زيارة: الحلاق يضغط **+1 besök** فيصل الزبون SMS برصيده.
- عند 5 من 5: يصل الزبون SMS تهنئة، ويظهر للحلاق زر **🎁 Lös in gratis klippning**. عند الضغط عليه بعد الحلاقة المجانية يعود الكرت إلى 0 ويبدأ من جديد.
- الحملات تُرسل فقط لمن وافق على الرسائل ولم يلغِ الاشتراك، ويُضاف لها تلقائياً `Avregistrera: STOP`.

## طلب تقييم على جوجل في رسالة الزيارة
عند الضغط على **+1 besök** تنتهي رسالة الزبون بطلب لطيف لتقييم الصالون، مثلاً:
`Tack för ditt besök hos Salong X! Du har nu 3/5 stämplar. Betygsätt oss gärna på Google (tar 10 sek): <الرابط>`
- الرابط يأتي من المتغير `NEXT_PUBLIC_GOOGLE_REVIEW_URL` في Vercel.
- للحصول عليه: افتح **Google Business Profile** للصالون > **Ask for reviews** (اطلب تقييمات) > انسخ الرابط (يشبه `https://g.page/r/.../review`).
- إذا تركت المتغير فارغاً، تُرسل الرسالة القديمة مع رابط كرت الزبون بدلاً من التقييم.
- الرسالة أطول من 160 حرفاً قليلاً، لذلك تُحسب غالباً كرسالتين في 46elks.
- النص موجود في الملف `app/api/admin/add-visit/route.js`.

## الأمان باختصار
- كل المفاتيح السرية موجودة فقط في Vercel (على الخادم)، ولا تصل أبداً لمتصفح الزبون.
- قاعدة البيانات مقفلة (RLS) ولا يمكن قراءتها من الإنترنت إلا عبر موقعك.
- لوحة الحلاق محمية بكلمة مرور وكوكي آمن (httpOnly) لمدة 7 أيام. تغيير `ADMIN_PASSWORD` يسجّل خروج الجميع.

## إضافة اللغة العربية لاحقاً
كل نصوص الموقع في ملف واحد: `lib/i18n.js`. انسخ قسم `en`، سمّه `ar`، ترجم النصوص، وأضف `"ar"` إلى `LANGS`. اتجاه الصفحة من اليمين لليسار يعمل تلقائياً.
