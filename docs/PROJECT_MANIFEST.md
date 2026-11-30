# فهرس حزمة MaYor Cloud Pro MTF

## التشغيل السحابي

- `.github/workflows/mayor.yml`: تشغيل يدوي عبر `workflow_dispatch`؛ لا يوجد جدول تلقائي مفعّل.
- `.github/workflows/weekly-report.yml`: تشغيل يدوي فقط؛ الجدولة الأسبوعية غير مفعّلة.
- `engine/scan.js`: كود المحرك السحابي الكامل.
- `engine/weekly_report.js`: كود التقرير الأسبوعي.
- `data/tracked.json`: قاعدة البيانات المسطحة للصفقات.

## المراقبة المحلية

- `dashboard/mayor_dashboard.html`: لوحة المراقبة العربية. افتحها في Chrome ثم اختر `data/tracked.json`.
- `dashboard/VERIFICATION.md`: نتيجة فحص الواجهة.

## الوثائق

- `README.md`: دليل التشغيل والحماية والقياس.
- `docs/architecture/CLOUD_PRO_SPEC.md`: مواصفات الاستراتيجية وقواعدها.
- `خطة_تطوير_و_تحسين_MaYor.md`: خارطة التطوير السابقة.
- `docs/integrations/GOOGLE_SHEET_LINK.md`: خيار Google Sheets المؤجل.

## ملاحظات أمنية

الحزمة لا تحتوي على Bot Token أو GitHub PAT. يجب وضع الأسرار في GitHub Secrets فقط. لا تشارك أي توكن سبق نشره، وقم بتدويره قبل الاستخدام التجاري.
