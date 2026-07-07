# نظام استلام وتسليم الكتب — دليل المشروع

> هذا الملف يشرح كيف يعمل المشروع الحالي (Frontend فقط) لمساعدتك في تحويله إلى Laravel.

---

## 1. نظرة عامة

**الغرض:** نظام إدارة مخزون كتب للفروع — تسجيل استلام (IN) وتسليم (OUT) كتب للفروع والأفراد، مع جرد ومتابعة.

**النوع الحالي:** تطبيق ويب **Single Page Application** بدون Backend:
- HTML + Tailwind CSS + JavaScript vanilla
- كل البيانات في **localStorage** + ملف `data.json` اختياري للمزامنة
- لا يوجد API ولا قاعدة بيانات ولا مصادقة مستخدمين

**اللغة والواجهة:** عربي (RTL)، responsive (موبايل + ديسktop)

---

## 2. هيكل الملفات

```
book-stor/
├── index.html          # كل واجهات التطبيق (7 أقسام + تفاصيل الفرع)
├── js/
│   ├── app.js          # كل منطق التطبيق (~2200 سطر)
│   └── tailwind.config.js
├── css/
│   └── styles.css      # أنماط إضافية (glass effect، موبايل، إلخ)
├── data.json           # ملف بيانات افتراضي (فارغ أو للمزامنة)
└── docs/
    └── PROJECT.md      # هذا الملف
```

**المكتبات الخارجية (CDN):**
- Tailwind CSS
- SheetJS (`xlsx`) — استيراد/تصدير Excel

---

## 3. نموذج البيانات (Data Model)

كل البيانات تُخزَّن في payload واحد:

```json
{
  "version": 1,
  "lastUpdated": "2026-07-07T12:00:00.000Z",
  "groups": [],
  "books": [],
  "branches": [],
  "transactions": []
}
```

### 3.1 المجموعة (Group)

| الحقل | النوع | الوصف |
|-------|------|-------|
| `id` | string | معرف فريد (timestamp + random) |
| `name` | string | اسم المجموعة (مثل Spark) |

**قواعد:**
- اسم المجموعة فريد (case-insensitive)
- لا يُحذف إذا كان أي كتاب فيها مرتبط بعملية

### 3.2 الكتاب (Book)

| الحقل | النوع | الوصف |
|-------|------|-------|
| `id` | string | معرف فريد |
| `title` | string | عنوان الكتاب |
| `stock` | integer | المخزون الحالي (≥ 0) |
| `groupId` | string | FK → Group |

**قواعد:**
- عنوان الكتاب فريد **داخل نفس المجموعة** (case-insensitive)
- لا يُحذف إذا كان مرتبطاً بعملية
- تعديل العنوان/المجموعة يُحدَّث في سجل العمليات المرتبطة

### 3.3 الفرع (Branch)

| الحقل | النوع | الوصف |
|-------|------|-------|
| `id` | string | معرف فريد |
| `name` | string | اسم الفرع |

**قواعد:**
- اسم الفرع فريد (case-insensitive)
- يمكن حذفه حتى لو مرتبط بعمليات (العمليات تبقى باسم الفرع كنص)

### 3.4 العملية (Transaction)

| الحقل | النوع | الوصف |
|-------|------|-------|
| `id` | string | معرف فريد |
| `date` | ISO string | تاريخ ووقت العملية |
| `groupId` | string | FK → Group (denormalized) |
| `groupName` | string | اسم المجموعة (denormalized) |
| `bookId` | string | FK → Book |
| `bookTitle` | string | عنوان الكتاب (denormalized) |
| `branchId` | string | FK → Branch |
| `branch` | string | اسم الفرع (denormalized) |
| `handledBy` | string | اسم المستلم/المسلّم |
| `type` | `"IN"` \| `"OUT"` | استلام أو تسليم |
| `quantity` | integer | العدد (> 0) |
| `notes` | string | ملاحظات اختيارية |

**ملاحظة مهمة:** العملية الواحدة = **كتاب واحد**. عند تسجيل عملية متعددة الكتب، يُنشأ **transaction منفصل لكل كتاب** بنفس `date` و`handledBy` و`branch`.

---

## 4. منطق الأعمال (Business Logic)

### 4.1 تأثير العمليات على المخزون

```
IN  (استلام)  → stock += quantity
OUT (تسليم)   → stock -= quantity  (مرفوض إذا stock < quantity)
```

**عند تعديل عملية:**
1. `undoTransactionEffect` — عكس تأثير العملية القديمة
2. تحديث حقول العملية
3. `applyTransactionEffect` — تطبيق التأثير الجديد

**عند حذف عملية:**
- عكس التأثير على المخزون ثم حذف السجل

### 4.2 الجرد (Inventory)

- المستخدم يدخل العدد الفعلي لكل كتاب
- النظام يحسب الفرق: `physical - stock`
- زر "تحديث المخزون بالجرد" يكتب العدد الفعلي مباشرة في `book.stock` (بدون إنشاء transaction)

### 4.3 إحصائيات الفرع

من عمليات `OUT` فقط:
- **عدد الطلبات:** عدد timestamps فريدة (`date`)
- **عدد الكتب:** أنواع كتب مختلفة
- **إجمالي النسخ:** مجموع `quantity`

### 4.4 لوحة التحكم

- إجمالي المخزون = مجموع `books.stock`
- إجمالي IN/OUT = مجموع `quantity` حسب النوع
- آخر 5 عمليات

---

## 5. الشاشات والميزات

| القسم | `data-section` | الوظيفة |
|-------|----------------|---------|
| لوحة التحكم | `dashboard` | إحصائيات + مخزون حسب المجموعة + آخر عمليات |
| المجموعات | `groups` | إنشاء مجموعة + إضافة كتب دفعة واحدة |
| إدارة الكتب | `books` | CRUD كتب + Excel |
| إدارة الفروع | `branches` | CRUD فروع + عرض تفاصيل |
| تفاصيل الفرع | `branch-detail` | إحصائيات تسليمات OUT |
| عملية جديدة | `transaction` | تسجيل IN/OUT متعدد الكتب |
| جرد المخزون | `inventory` | مقارنة العدد الفعلي بالمسجل |
| سجل العمليات | `history` | عرض/تعديل/حذف + تصدير Excel |

**التنقل:** SPA — `switchSection(name)` يُخفي/يُظهر `<section>` بدون reload.

---

## 6. التخزين والمزامنة

### 6.1 مصادر البيانات (بالأولوية عند التحميل)

1. **localStorage** — `bookstor_snapshot` (+ مفاتيح منفصلة للتوافق)
2. **data.json** في مجلد المشروع (via `fetch`)
3. **ملف مرتبط** عبر File System Access API (Chrome/Edge)

يُختار المصدر الأحدث حسب `lastUpdated`.

### 6.2 الحفظ

```
saveAllData() → buildDataPayload() → localStorage + linked file
```

### 6.3 المزامنة التلقائية

- كل 5 ثوانٍ: `syncPullFromRemote()`
- عند focus/visibility: سحب من الملف
- `storage` event: مزامنة بين تبويبات المتصفح

**في Laravel:** هذا كله يُستبدل بـ API + Database + (اختياري) WebSockets/Polling.

---

## 7. الاستيراد والتصدير

### 7.1 JSON

- تصدير/استيراد الـ payload كامل
- التحقق: `validateData()` — وجود arrays للـ books, branches, transactions

### 7.2 Excel (3 أوراق)

| الورقة | الأعمدة |
|--------|---------|
| الكتب | المجموعة، عنوان الكتاب، المخزون |
| الفروع | اسم الفرع |
| سجل العمليات | #، التاريخ، المجموعة، الكتاب، الفرع، المستلم، النوع، العدد، ملاحظات |

**الاستيراد:** يحدّث/يُنشئ كتب وفروع فقط (لا يستورد transactions من Excel).

---

## 8. تدفق التطبيق (Flow)

```
DOMContentLoaded
    │
    ├─ restoreLinkedFileHandle()   ← IndexedDB
    ├─ loadData()                  ← localStorage / data.json / linked file
    ├─ initEventListeners()
    ├─ initAutoSync()
    └─ renderAll()
           │
           ├─ renderDashboard()
           ├─ renderGroups()
           ├─ renderBooks()
           ├─ renderBranches()
           ├─ renderInventory()
           ├─ renderTransactionDropdowns()
           └─ renderHistory()

أي تعديل (form submit / delete)
    │
    ├─ تحديث arrays في الذاكرة
    ├─ saveAllData()
    └─ renderAll()
```

---

## 9. خطة التحويل إلى Laravel

### 9.1 البنية المقترحة

```
app/
├── Models/
│   ├── Group.php
│   ├── Book.php
│   ├── Branch.php
│   └── Transaction.php
├── Http/Controllers/
│   ├── DashboardController.php
│   ├── GroupController.php
│   ├── BookController.php
│   ├── BranchController.php
│   ├── TransactionController.php
│   ├── InventoryController.php
│   └── ExportController.php
database/migrations/
├── create_groups_table.php
├── create_books_table.php
├── create_branches_table.php
└── create_transactions_table.php
resources/views/
└── (Blade layouts + sections أو Inertia/Vue)
routes/web.php
```

### 9.2 جداول قاعدة البيانات

```sql
-- groups
id (bigint PK), name (string unique), timestamps

-- books
id (bigint PK), group_id (FK), title (string), stock (unsigned int default 0)
unique(group_id, title)  -- أو lower(title) حسب DB

-- branches
id (bigint PK), name (string unique), timestamps

-- transactions
id (bigint PK)
book_id (FK), branch_id (FK)
type (enum: IN, OUT)
quantity (unsigned int)
handled_by (string)
notes (text nullable)
transaction_at (datetime)   -- بدل date في JSON
-- denormalized (اختياري للأداء/التاريخ):
group_name, book_title, branch_name
timestamps
```

**توصية:** في Laravel استخدم `bigint auto-increment` بدل string IDs. عند استيراد `data.json` القديم، أنشئ mapping من old id → new id.

### 9.3 Mapping الوظائف → Laravel

| JS الحالي | Laravel |
|-----------|---------|
| `saveAllData()` | Eloquent `save()` + DB transaction |
| `loadData()` | Controller `index()` + Eloquent queries |
| `renderAll()` | Blade `@foreach` أو Livewire/Inertia reactive |
| `applyTransactionEffect()` | Service class: `TransactionService::apply()` |
| `undoTransactionEffect()` | `TransactionService::undo()` |
| `validateData()` | Form Request validation |
| `exportInventoryExcel()` | `maatwebsite/excel` أو `PhpSpreadsheet` |
| `importInventoryExcel()` | Import class + validation |
| `generateId()` | `$model->id` (auto) أو `Str::uuid()` |
| File sync / localStorage | **يُحذف** — DB هو المصدر الوحيد |

### 9.4 Routes مقترحة

```php
Route::get('/', [DashboardController::class, 'index'])->name('dashboard');

Route::resource('groups', GroupController::class)->except(['show']);
Route::post('groups/{group}/books', [GroupController::class, 'addBooks']);

Route::resource('books', BookController::class);
Route::resource('branches', BranchController::class);
Route::get('branches/{branch}', [BranchController::class, 'show'])->name('branches.show');

Route::resource('transactions', TransactionController::class);
Route::get('inventory', [InventoryController::class, 'index'])->name('inventory.index');
Route::post('inventory/apply', [InventoryController::class, 'apply'])->name('inventory.apply');

Route::get('export/excel', [ExportController::class, 'excel'])->name('export.excel');
Route::post('import/excel', [ExportController::class, 'importExcel'])->name('import.excel');
Route::get('export/json', [ExportController::class, 'json'])->name('export.json');
Route::post('import/json', [ExportController::class, 'importJson'])->name('import.json');
```

### 9.5 Service Layer — مثال TransactionService

```php
class TransactionService
{
    public function create(array $items, Branch $branch, string $type, string $handledBy, ?string $notes): void
    {
        DB::transaction(function () use ($items, $branch, $type, $handledBy, $notes) {
            $at = now();
            foreach ($items as $item) {
                $book = Book::lockForUpdate()->findOrFail($item['book_id']);
                if ($type === 'OUT' && $item['quantity'] > $book->stock) {
                    throw new InsufficientStockException($book);
                }
                $type === 'IN'
                    ? $book->increment('stock', $item['quantity'])
                    : $book->decrement('stock', $item['quantity']);

                Transaction::create([
                    'book_id' => $book->id,
                    'branch_id' => $branch->id,
                    'type' => $type,
                    'quantity' => $item['quantity'],
                    'handled_by' => $handledBy,
                    'notes' => $notes,
                    'transaction_at' => $at,
                    // denormalized fields...
                ]);
            }
        });
    }

    public function update(Transaction $tx, ...): void { /* undo + apply */ }
    public function delete(Transaction $tx): void { /* undo + delete */ }
}
```

### 9.6 ما يحتاج قرار منك

| الموضوع | الخيارات |
|---------|----------|
| Frontend | Blade + Alpine.js / Livewire / Inertia+Vue |
| Auth | Laravel Breeze — مستخدم واحد أو multi-user |
| Multi-tenant | فروع منفصلة لكل مستخدم؟ |
| API | REST فقط أو أيضاً SPA منفصل |
| Soft deletes | للكتب/المجموعات/العمليات |

### 9.7 خطوات التنفيذ المقترحة

1. `laravel new book-stor-api` + migrations + models + relationships
2. Seeder لاستيراد `data.json` الحالي
3. `TransactionService` — أهم جزء (منطق المخزون)
4. Controllers + Form Requests
5. نقل UI من `index.html` إلى Blade (أو Livewire components)
6. Excel import/export
7. (اختياري) Authentication + policies
8. اختبارات Feature لـ: IN, OUT, edit, delete, insufficient stock, inventory apply

### 9.8 Eloquent Relationships

```php
// Group hasMany Books
// Book belongsTo Group, hasMany Transactions
// Branch hasMany Transactions
// Transaction belongsTo Book, Branch
```

---

## 10. نقاط حرجة عند التحويل

1. **Concurrency:** في JS لا يوجد race condition حقيقي. في Laravel استخدم `DB::transaction` + `lockForUpdate()` على الكتاب عند OUT.
2. **Denormalization:** `bookTitle`, `groupName`, `branch` في transactions — إما تحتفظ بها (للسجل التاريخي) أو تعتمد على joins فقط.
3. **عملية متعددة الكتب:** حالياً transactions منفصلة بنفس timestamp — حافظ على نفس السلوك أو أنشئ `orders` table + `order_items`.
4. **الجرد:** لا ينشئ transaction — يحدّث stock مباشرة. قرر إن كنت تريد audit log.
5. **حذف الفرع:** حالياً مسموح — في Laravel قرر: cascade, restrict, أو soft delete.
6. **RTL + Tailwind:** انقل `dir="rtl"` و classes كما هي في layout Blade.

---

## 11. مرجع سريع — دوال JS الرئيسية

| الدالة | الملف | الغرض |
|--------|-------|-------|
| `buildDataPayload()` | app.js | تجميع كل البيانات |
| `saveAllData()` | app.js | حفظ localStorage + file |
| `loadData()` | app.js | تحميل من المصادر |
| `applyTransactionEffect()` | app.js | IN/OUT على stock |
| `undoTransactionEffect()` | app.js | عكس العملية |
| `saveTxEdit()` | app.js | تعديل عملية |
| `deleteTx()` | app.js | حذف + استرجاع stock |
| `applyInventoryCounts()` | app.js | تحديث stock من الجرد |
| `getBranchDeliveryStats()` | app.js | إحصائيات الفرع |
| `importInventoryExcel()` | app.js | استيراد Excel |
| `exportInventoryExcel()` | app.js | تصدير Excel |
| `switchSection()` | app.js | التنقل بين الأقسام |
| `renderAll()` | app.js | إعادة رسم كل الواجهة |

---

## 12. تشغيل المشروع الحالي

```bash
# أي static server، مثلاً:
npx serve .
# أو
php -S localhost:8000
```

افتح `http://localhost:8000/index.html`

---

*آخر تحديث: يوليو 2026 — مبني على `js/app.js` و `index.html`*
