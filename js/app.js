// ─── Storage Keys ───
const STORAGE_KEYS = {
  books: 'bookstor_books',
  kits: 'bookstor_kits',
  branches: 'bookstor_branches',
  groups: 'bookstor_groups',
  transactions: 'bookstor_transactions',
  snapshot: 'bookstor_snapshot',
  fileHandle: 'bookstor_has_file_handle',
};

const DATA_FILE_NAME = 'data.json';
const DATA_VERSION = 1;
const KIT_TYPES = ['Arduino', 'IOT'];

// ─── State ───
let books = [];
let kits = [];
let branches = [];
let groups = [];
let transactions = [];
let jsonFileHandle = null;
let editingBookId = null;
let editingKitId = null;
let editingTxId = null;
let viewingBranchId = null;
let inventoryCounts = {};
let inventoryShowMismatchOnly = false;
let pageFilters = { groupId: '', itemKey: '', branchId: '' };
let currentLastUpdated = null;
let isApplyingRemote = false;
let saveQueue = Promise.resolve();
let syncIntervalId = null;
const SYNC_INTERVAL_MS = 5000;
const IDB_NAME = 'bookstor_db';
const IDB_STORE = 'kv';
const IDB_HANDLE_KEY = 'jsonFileHandle';

// ─── Data Payload ───
function buildDataPayload() {
  return {
    version: DATA_VERSION,
    lastUpdated: new Date().toISOString(),
    groups,
    books,
    kits,
    branches,
    transactions,
  };
}

function validateData(data) {
  return data && typeof data === 'object' && Array.isArray(data.books) && Array.isArray(data.branches) && Array.isArray(data.transactions);
}

function applyData(data) {
  groups = data.groups || [];
  books = data.books || [];
  kits = (data.kits || []).map(normalizeKit);
  branches = data.branches || [];
  transactions = data.transactions || [];
}

function saveToLocalStorage() {
  const payload = buildDataPayload();
  localStorage.setItem(STORAGE_KEYS.snapshot, JSON.stringify(payload));
  localStorage.setItem(STORAGE_KEYS.groups, JSON.stringify(groups));
  localStorage.setItem(STORAGE_KEYS.books, JSON.stringify(books));
  localStorage.setItem(STORAGE_KEYS.kits, JSON.stringify(kits));
  localStorage.setItem(STORAGE_KEYS.branches, JSON.stringify(branches));
  localStorage.setItem(STORAGE_KEYS.transactions, JSON.stringify(transactions));
}

function getLocalSnapshot() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.snapshot);
    if (raw) {
      const data = JSON.parse(raw);
      if (validateData(data)) return data;
    }
  } catch { /* fall through */ }

  try {
    const data = {
      version: DATA_VERSION,
      lastUpdated: null,
      groups: JSON.parse(localStorage.getItem(STORAGE_KEYS.groups)) || [],
      books: JSON.parse(localStorage.getItem(STORAGE_KEYS.books)) || [],
      kits: JSON.parse(localStorage.getItem(STORAGE_KEYS.kits)) || [],
      branches: JSON.parse(localStorage.getItem(STORAGE_KEYS.branches)) || [],
      transactions: JSON.parse(localStorage.getItem(STORAGE_KEYS.transactions)) || [],
    };
    if (validateData(data)) return data;
  } catch { /* fall through */ }

  return null;
}

function isNewer(source, target) {
  if (!source?.lastUpdated) return false;
  if (!target?.lastUpdated) return true;
  return new Date(source.lastUpdated) > new Date(target.lastUpdated);
}

// ─── IndexedDB (حفظ ربط الملف بين الجلسات) ───
function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet(key) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function persistFileHandle(handle) {
  if (!handle) return;
  try {
    await idbSet(IDB_HANDLE_KEY, handle);
    localStorage.setItem(STORAGE_KEYS.fileHandle, '1');
  } catch { /* ignore */ }
}

async function restoreLinkedFileHandle() {
  try {
    const handle = await idbGet(IDB_HANDLE_KEY);
    if (!handle || typeof handle.queryPermission !== 'function') return;

    let perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm === 'granted') jsonFileHandle = handle;
  } catch { /* ignore */ }
}

async function readLinkedFileData() {
  if (!jsonFileHandle) return null;
  try {
    const file = await jsonFileHandle.getFile();
    const data = JSON.parse(await file.text());
    return validateData(data) ? data : null;
  } catch {
    return null;
  }
}

// ─── JSON File Persistence ───
async function writeToLinkedFile(payload) {
  if (!jsonFileHandle) return false;

  try {
    const writable = await jsonFileHandle.createWritable();
    await writable.write(JSON.stringify(payload, null, 2));
    await writable.close();
    return true;
  } catch {
    jsonFileHandle = null;
    localStorage.removeItem(STORAGE_KEYS.fileHandle);
    return false;
  }
}

function downloadJsonFile(payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = DATA_FILE_NAME;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

async function saveAllData() {
  saveQueue = saveQueue.then(async () => {
    const payload = buildDataPayload();
    currentLastUpdated = payload.lastUpdated;
    saveToLocalStorage();
    await writeToLinkedFile(payload);
    updateSyncUI('saved');
  });
  return saveQueue;
}

function updateSyncUI(mode = 'idle') {
  const linked = !!jsonFileHandle;
  let text = '';
  let color = 'text-slate-500';

  if (mode === 'saved') {
    text = linked
      ? '🟢 محفوظ ومتزامن — كل التغييرات تظهر على كل الأجهزة المرتبطة'
      : '🟡 محفوظ محلياً — اربط data.json للمزامنة بين الأجهزة';
    color = linked ? 'text-emerald-600' : 'text-amber-600';
  } else if (mode === 'pulled') {
    text = '🔄 تم تحديث البيانات من مصدر آخر';
    color = 'text-indigo-600';
  } else if (linked) {
    text = '🟢 متصل بملف data.json — المزامنة التلقائية مفعّلة';
    color = 'text-emerald-600';
  } else {
    text = '🟡 محفوظ في هذا المتصفح — اربط data.json (Drive) للمزامنة';
    color = 'text-amber-600';
  }

  const els = [
    document.getElementById('data-file-status'),
    document.getElementById('data-file-status-sheet'),
    document.getElementById('sync-status-mobile'),
  ];
  els.forEach(el => {
    if (el) {
      el.textContent = text;
      el.className = el.id === 'sync-status-mobile'
        ? `text-[10px] truncate ${color}`
        : `text-xs leading-relaxed ${color}`;
    }
  });
}

function updateFileStatus(message) {
  updateSyncUI('idle');
  const els = [
    document.getElementById('data-file-status'),
    document.getElementById('data-file-status-sheet'),
  ];
  if (message) els.forEach(el => { if (el) el.textContent = message; });
}

const SECTION_TITLES = {
  dashboard: 'لوحة التحكم',
  groups: 'المجموعات',
  books: 'إدارة الكتب',
  kits: 'إدارة الكتات',
  branches: 'إدارة الفروع',
  transaction: 'عملية جديدة',
  history: 'سجل العمليات',
  inventory: 'جرد المخزون',
};

async function loadFromProjectJson() {
  try {
    const res = await fetch(`${DATA_FILE_NAME}?t=${Date.now()}`);
    if (!res.ok) return null;
    const data = await res.json();
    return validateData(data) ? data : null;
  } catch {
    return null;
  }
}

async function loadData() {
  const localData = getLocalSnapshot();
  const fileData = await loadFromProjectJson();
  const linkedData = await readLinkedFileData();

  let best = localData;
  if (fileData && isNewer(fileData, best)) best = fileData;
  if (linkedData && isNewer(linkedData, best)) best = linkedData;

  if (best) {
    applyData(best);
    currentLastUpdated = best.lastUpdated;
    saveToLocalStorage();
    updateSyncUI();
    return;
  }

  groups = [];
  books = [];
  kits = [];
  branches = [];
  transactions = [];
  currentLastUpdated = null;
  updateSyncUI();
}

async function applyRemoteData(data, source = 'remote') {
  if (!data || !validateData(data)) return false;
  if (data.lastUpdated === currentLastUpdated) return false;

  isApplyingRemote = true;
  applyData(data);
  currentLastUpdated = data.lastUpdated;
  saveToLocalStorage();
  renderAll();
  updateSyncUI('pulled');
  isApplyingRemote = false;

  if (source === 'tab') {
    showToast('تم تحديث البيانات — تبويب آخر عدّل البيانات', 'info');
  } else if (source === 'file') {
    showToast('تم تحديث البيانات من الملف المتزامن', 'info');
  }
  return true;
}

async function syncPullFromRemote() {
  if (isApplyingRemote || document.visibilityState === 'hidden') return;

  const local = buildDataPayload();
  const linkedData = await readLinkedFileData();
  const fileData = await loadFromProjectJson();

  let remote = null;
  if (linkedData && isNewer(linkedData, local)) remote = linkedData;
  if (fileData && isNewer(fileData, remote || local)) remote = fileData;

  if (remote) await applyRemoteData(remote, 'file');
}

function onStorageSyncEvent(e) {
  if (e.key !== STORAGE_KEYS.snapshot || !e.newValue) return;
  try {
    const data = JSON.parse(e.newValue);
    applyRemoteData(data, 'tab');
  } catch { /* ignore */ }
}

function initAutoSync() {
  window.addEventListener('storage', onStorageSyncEvent);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncPullFromRemote();
  });

  window.addEventListener('focus', () => syncPullFromRemote());

  if (syncIntervalId) clearInterval(syncIntervalId);
  syncIntervalId = setInterval(syncPullFromRemote, SYNC_INTERVAL_MS);
}

async function linkDataFile() {
  if (!window.showSaveFilePicker) {
    downloadJsonFile(buildDataPayload());
    showToast('تم تنزيل data.json — انقله لمجلد المشروع أو الجهاز الآخر', 'info');
    return;
  }

  try {
    jsonFileHandle = await window.showSaveFilePicker({
      suggestedName: DATA_FILE_NAME,
      types: [{ description: 'JSON Data', accept: { 'application/json': ['.json'] } }],
    });
    await persistFileHandle(jsonFileHandle);
    await saveAllData();
    showToast('تم الربط — كل تعديل هيتحفظ ويتزامن تلقائياً');
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast('تعذر ربط الملف', 'error');
    }
  }
}

async function reopenLinkedFile() {
  if (!window.showOpenFilePicker) return;

  try {
    [jsonFileHandle] = await window.showOpenFilePicker({
      types: [{ description: 'JSON Data', accept: { 'application/json': ['.json'] } }],
      multiple: false,
    });
    await persistFileHandle(jsonFileHandle);
    const file = await jsonFileHandle.getFile();
    const text = await file.text();
    const data = JSON.parse(text);
    if (!validateData(data)) {
      showToast('ملف JSON غير صالح', 'error');
      jsonFileHandle = null;
      return;
    }
    applyData(data);
    await saveAllData();
    renderAll();
    showToast('تم ربط الملف وتحميل البيانات');
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast('تعذر فتح الملف', 'error');
    }
  }
}

function exportJsonData() {
  const payload = buildDataPayload();
  downloadJsonFile(payload);
  showToast('تم تنزيل data.json — ضعه في مجلد المشروع على الجهاز الآخر');
}

function importJsonData(file) {
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const data = JSON.parse(e.target.result);
      if (!validateData(data)) {
        showToast('ملف JSON غير صالح', 'error');
        return;
      }
      applyData(data);
      await saveAllData();
      renderAll();
      showToast('تم استيراد البيانات بنجاح');
    } catch {
      showToast('تعذر قراءة الملف', 'error');
    }
  };
  reader.readAsText(file, 'UTF-8');
}

// ─── Excel Import/Export ───
function normalizeHeaderCell(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function findColumnIndex(headers, aliases) {
  for (let i = 0; i < headers.length; i++) {
    const cell = normalizeHeaderCell(headers[i]);
    if (!cell) continue;
    if (aliases.some(alias => cell === alias || cell.includes(alias))) return i;
  }
  return -1;
}

function isTransactionHeaders(headers) {
  const joined = headers.map(normalizeHeaderCell).join('|');
  return joined.includes('النوع') || joined.includes('المستلم') || joined.includes('type');
}

function findOrCreateGroup(name) {
  const trimmed = name.trim();
  let group = groups.find(g => g.name.toLowerCase() === trimmed.toLowerCase());
  if (group) return { group, created: false };
  group = { id: generateId(), name: trimmed };
  groups.push(group);
  return { group, created: true };
}

function upsertBook(groupId, title, stock) {
  const key = title.toLowerCase();
  const existing = books.find(b => b.groupId === groupId && b.title.toLowerCase() === key);
  if (existing) {
    existing.title = title;
    existing.stock = stock;
    return 'updated';
  }
  books.push({ id: generateId(), title, stock, groupId });
  return 'added';
}

function importBooksFromRows(rows, stats) {
  if (!rows.length) return;

  const headers = rows[0].map(cell => String(cell ?? ''));
  if (isTransactionHeaders(headers)) {
    throw new Error('transaction_file');
  }

  const groupCol = findColumnIndex(headers, ['المجموعة', 'اسم المجموعة', 'group']);
  const titleCol = findColumnIndex(headers, ['عنوان الكتاب', 'الكتاب', 'book', 'title']);
  const stockCol = findColumnIndex(headers, ['المخزون', 'العدد', 'stock', 'quantity', 'الكمية']);

  if (titleCol === -1) return;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || !row.some(cell => String(cell ?? '').trim())) continue;

    const title = String(row[titleCol] ?? '').trim();
    if (!title) {
      stats.rowsSkipped++;
      continue;
    }

    let groupName = groupCol !== -1 ? String(row[groupCol] ?? '').trim() : '';
    if (!groupName) groupName = 'عام';

    const stockRaw = stockCol !== -1 ? row[stockCol] : 0;
    const stock = parseInt(stockRaw, 10);
    if (isNaN(stock) || stock < 0) {
      stats.rowsSkipped++;
      continue;
    }

    const { group, created } = findOrCreateGroup(groupName);
    if (created) stats.groupsCreated++;

    const result = upsertBook(group.id, title, stock);
    if (result === 'added') stats.booksAdded++;
    else stats.booksUpdated++;
  }
}

function upsertKit(kitType, title, stock) {
  const type = normalizeKitType(kitType);
  const key = title.toLowerCase();
  const existing = kits.find(k => k.kitType === type && k.title.toLowerCase() === key);
  if (existing) {
    existing.title = title;
    existing.stock = stock;
    existing.kitType = type;
    return 'updated';
  }
  kits.push({ id: generateId(), title, stock, kitType: type });
  return 'added';
}

function importKitsFromRows(rows, stats) {
  if (!rows.length) return;

  const headers = rows[0].map(cell => String(cell ?? ''));
  if (isTransactionHeaders(headers)) {
    throw new Error('transaction_file');
  }

  const typeCol = findColumnIndex(headers, ['النوع', 'type', 'kit type', 'kittype']);
  const titleCol = findColumnIndex(headers, ['اسم الكت', 'الكت', 'kit', 'title', 'عنوان']);
  const stockCol = findColumnIndex(headers, ['المخزون', 'العدد', 'stock', 'quantity', 'الكمية']);

  if (titleCol === -1) return;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || !row.some(cell => String(cell ?? '').trim())) continue;

    const title = String(row[titleCol] ?? '').trim();
    if (!title) {
      stats.rowsSkipped++;
      continue;
    }

    const kitTypeRaw = typeCol !== -1 ? String(row[typeCol] ?? '').trim() : 'Arduino';
    const kitType = normalizeKitType(kitTypeRaw);

    const stockRaw = stockCol !== -1 ? row[stockCol] : 0;
    const stock = parseInt(stockRaw, 10);
    if (isNaN(stock) || stock < 0) {
      stats.rowsSkipped++;
      continue;
    }

    const result = upsertKit(kitType, title, stock);
    if (result === 'added') stats.kitsAdded++;
    else stats.kitsUpdated++;
  }
}

function importBranchesFromRows(rows, stats) {
  if (!rows.length) return;

  const headers = rows[0].map(cell => String(cell ?? ''));
  const branchCol = findColumnIndex(headers, ['اسم الفرع', 'الفرع', 'branch', 'فرع']);
  const col = branchCol !== -1 ? branchCol : 0;
  const hasHeader = branchCol !== -1;
  const startRow = hasHeader ? 1 : 0;

  for (let i = startRow; i < rows.length; i++) {
    const row = rows[i];
    const name = String(row[col] ?? '').trim();
    if (!name) continue;

    const exists = branches.some(b => b.name.toLowerCase() === name.toLowerCase());
    if (exists) {
      stats.branchesSkipped++;
      continue;
    }
    branches.push({ id: generateId(), name });
    stats.branchesAdded++;
  }
}

function buildExcelWorkbook() {
  const booksSheet = [
    ['المجموعة', 'عنوان الكتاب', 'المخزون'],
    ...books.map(b => [getGroupName(b.groupId), b.title, b.stock]),
  ];

  const kitsSheet = [
    ['النوع', 'اسم الكت', 'المخزون'],
    ...kits.map(k => [k.kitType, k.title, k.stock]),
  ];

  const branchesSheet = [
    ['اسم الفرع'],
    ...branches.map(b => [b.name]),
  ];

  const sortedTx = [...transactions].reverse();
  const transactionsSheet = [
    ['#', 'التاريخ والوقت', 'النوع', 'المجموعة', 'العنصر', 'الفرع', 'المستلم / المسلّم', 'IN/OUT', 'العدد', 'ملاحظات'],
    ...sortedTx.map((tx, i) => [
      sortedTx.length - i,
      formatDate(tx.date),
      getTxItemType(tx) === 'kit' ? 'كت' : 'كتاب',
      getTxCategoryLabel(tx),
      getTxItemTitle(tx),
      tx.branch,
      tx.handledBy,
      tx.type === 'IN' ? 'استلام (IN)' : 'تسليم (OUT)',
      tx.quantity,
      tx.notes || '',
    ]),
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(booksSheet), 'الكتب');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(kitsSheet), 'الكتات');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(branchesSheet), 'الفروع');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(transactionsSheet), 'سجل العمليات');
  return workbook;
}

function exportInventoryExcel() {
  if (typeof XLSX === 'undefined') {
    showToast('مكتبة الإكسيل غير محمّلة — تحقق من الاتصال', 'error');
    return;
  }

  const date = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(buildExcelWorkbook(), `المخزون_${date}.xlsx`);
  showToast('تم تصدير الإكسيل — الكتب والكتات والفروع وسجل العمليات');
}

async function importInventoryExcel(file) {
  if (!file) return;

  if (typeof XLSX === 'undefined') {
    showToast('مكتبة الإكسيل غير محمّلة — تحقق من الاتصال', 'error');
    return;
  }

  try {
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array', codepage: 65001 });

    const stats = {
      booksAdded: 0,
      booksUpdated: 0,
      kitsAdded: 0,
      kitsUpdated: 0,
      groupsCreated: 0,
      branchesAdded: 0,
      branchesSkipped: 0,
      rowsSkipped: 0,
    };

    const booksSheetName = workbook.SheetNames.find(name => name === 'الكتب' || normalizeHeaderCell(name).includes('كتب'))
      || workbook.SheetNames[0];

    if (booksSheetName) {
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[booksSheetName], { header: 1, defval: '', raw: false });
      importBooksFromRows(rows, stats);
    }

    const kitsSheetName = workbook.SheetNames.find(name => name === 'الكتات' || normalizeHeaderCell(name).includes('كتات'));
    if (kitsSheetName) {
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[kitsSheetName], { header: 1, defval: '', raw: false });
      importKitsFromRows(rows, stats);
    }

    const branchesSheetName = workbook.SheetNames.find(name => name === 'الفروع' || normalizeHeaderCell(name).includes('فروع'));
    if (branchesSheetName) {
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[branchesSheetName], { header: 1, defval: '', raw: false });
      importBranchesFromRows(rows, stats);
    }

    const totalChanges = stats.booksAdded + stats.booksUpdated + stats.kitsAdded + stats.kitsUpdated + stats.branchesAdded + stats.groupsCreated;
    if (totalChanges === 0 && stats.rowsSkipped > 0) {
      showToast('لم يُستورد شيء — تأكد من أعمدة الملف (المجموعة، عنوان الكتاب، المخزون)', 'error');
      return;
    }
    if (totalChanges === 0) {
      showToast('الملف فارغ أو لا يحتوي بيانات صالحة', 'error');
      return;
    }

    await saveAllData();
    renderAll();

    const parts = [];
    if (stats.booksAdded) parts.push(`${stats.booksAdded} كتاب جديد`);
    if (stats.booksUpdated) parts.push(`${stats.booksUpdated} كتاب محدّث`);
    if (stats.kitsAdded) parts.push(`${stats.kitsAdded} كت جديد`);
    if (stats.kitsUpdated) parts.push(`${stats.kitsUpdated} كت محدّث`);
    if (stats.groupsCreated) parts.push(`${stats.groupsCreated} مجموعة`);
    if (stats.branchesAdded) parts.push(`${stats.branchesAdded} فرع`);
    if (stats.branchesSkipped) parts.push(`${stats.branchesSkipped} فرع موجود`);
    showToast(`تم الاستيراد: ${parts.join(' · ')}`);
  } catch (err) {
    if (err.message === 'transaction_file') {
      showToast('هذا ملف سجل عمليات — استخدم ملف المخزون (الكتب والفروع)', 'error');
    } else {
      showToast('تعذر قراءة الملف — استخدم ملف الإكسيل المُصدَّر من الموقع', 'error');
    }
  }
}

function triggerFileImport(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;
  input.value = '';
  input.click();
  closeMobileMenu();
}

function triggerExcelImport() {
  triggerFileImport('input-import-excel');
}

// ─── Toast ───
function showToast(message, type = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = 'fixed top-5 left-1/2 -translate-x-1/2 z-50 px-5 py-3 rounded-xl glass-strong shadow-2xl text-sm font-medium transition-all';
  if (type === 'success') toast.classList.add('text-emerald-700', 'border', 'border-emerald-200', 'bg-white');
  else if (type === 'error') toast.classList.add('text-rose-700', 'border', 'border-rose-200', 'bg-white');
  else toast.classList.add('text-indigo-700', 'border', 'border-indigo-200', 'bg-white');
  toast.classList.remove('hidden');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.add('hidden'), 4000);
}

// ─── Navigation ───
function switchSection(name) {
  closeMobileMenu();
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  document.getElementById('section-' + name)?.classList.add('active');
  const navSection = name === 'branch-detail' ? 'branches' : name;
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === navSection);
  });
  document.querySelectorAll('.mobile-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === navSection);
  });
  const pageTitle = document.getElementById('mobile-page-title');
  if (pageTitle) {
    if (name === 'branch-detail' && viewingBranchId) {
      pageTitle.textContent = getBranchById(viewingBranchId)?.name || 'تفاصيل الفرع';
    } else if (SECTION_TITLES[name]) {
      pageTitle.textContent = SECTION_TITLES[name];
    }
  }

  if (window.innerWidth < 768) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  renderPageFilterBar();
}

function openMobileMenu() {
  document.getElementById('mobile-menu-overlay')?.classList.remove('hidden');
  document.getElementById('mobile-menu-sheet')?.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeMobileMenu() {
  document.getElementById('mobile-menu-overlay')?.classList.add('hidden');
  document.getElementById('mobile-menu-sheet')?.classList.add('hidden');
  document.body.style.overflow = '';
}

// ─── Helpers ───
function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function formatDate(iso) {
  const d = new Date(iso);
  return d.toLocaleString('ar-EG', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

function getBookById(id) {
  return books.find(b => b.id === id);
}

function getKitById(id) {
  return kits.find(k => k.id === id);
}

function getTxItemType(tx) {
  return tx.itemType === 'kit' || tx.kitId ? 'kit' : 'book';
}

function getTxItemTitle(tx) {
  return getTxItemType(tx) === 'kit' ? (tx.kitTitle || '—') : (tx.bookTitle || '—');
}

function getTxItemLabel(tx) {
  return getTxItemType(tx) === 'kit' ? 'كت' : 'كتاب';
}

function normalizeKitType(value) {
  const v = String(value ?? '').trim();
  if (v.toLowerCase() === 'arduino' || v.toLowerCase() === 'ardoino') return 'Arduino';
  if (v.toLowerCase() === 'iot') return 'IOT';
  return KIT_TYPES.includes(v) ? v : 'Arduino';
}

function normalizeKit(kit) {
  return {
    id: kit.id,
    title: kit.title,
    stock: typeof kit.stock === 'number' ? kit.stock : parseInt(kit.stock, 10) || 0,
    kitType: normalizeKitType(kit.kitType),
  };
}

function getTxCategoryLabel(tx) {
  if (getTxItemType(tx) === 'kit') return tx.kitType || '—';
  return tx.groupName || getGroupName(tx.groupId);
}

function getGroupById(id) {
  return groups.find(g => g.id === id);
}

function getGroupName(groupId) {
  if (!groupId) return 'بدون مجموعة';
  return getGroupById(groupId)?.name || 'بدون مجموعة';
}

function getBranchById(id) {
  return branches.find(b => b.id === id);
}

function getBranchTransactions(branchId) {
  const branch = getBranchById(branchId);
  if (!branch) return [];
  return transactions.filter(tx =>
    tx.branchId === branchId || (!tx.branchId && tx.branch === branch.name)
  );
}

function getBranchDeliveryStats(branchId) {
  const outTxs = getBranchTransactions(branchId).filter(tx => tx.type === 'OUT');
  const orderKeys = new Set(outTxs.map(tx => tx.date));
  const bookMap = new Map();

  outTxs.forEach(tx => {
    const key = getTxItemType(tx) === 'kit'
      ? `kit:${tx.kitId || tx.kitTitle}`
      : `book:${tx.bookId || tx.bookTitle}`;
    const existing = bookMap.get(key) || {
      bookId: tx.bookId,
      kitId: tx.kitId,
      itemType: getTxItemType(tx),
      title: getTxItemTitle(tx),
      groupName: getTxCategoryLabel(tx),
      quantity: 0,
    };
    existing.quantity += tx.quantity;
    bookMap.set(key, existing);
  });

  const books = [...bookMap.values()].sort((a, b) => b.quantity - a.quantity);
  const totalCopies = outTxs.reduce((sum, tx) => sum + tx.quantity, 0);

  return {
    orderCount: orderKeys.size,
    bookTypesCount: books.length,
    totalCopies,
    books,
  };
}

function openBranchDetail(id) {
  if (!getBranchById(id)) return;
  viewingBranchId = id;
  switchSection('branch-detail');
  renderBranchDetail();
}

function closeBranchDetail() {
  viewingBranchId = null;
  switchSection('branches');
}

function renderBranchDetail() {
  const branch = getBranchById(viewingBranchId);
  if (!branch) {
    closeBranchDetail();
    return;
  }

  const stats = getBranchDeliveryStats(viewingBranchId);
  const titleEl = document.getElementById('branch-detail-title');
  const subtitleEl = document.getElementById('branch-detail-subtitle');
  const ordersEl = document.getElementById('branch-stat-orders');
  const booksEl = document.getElementById('branch-stat-books');
  const copiesEl = document.getElementById('branch-stat-copies');
  const listEl = document.getElementById('branch-books-list');
  const emptyEl = document.getElementById('branch-books-empty');

  if (titleEl) titleEl.textContent = branch.name;
  if (subtitleEl) subtitleEl.textContent = 'ملخص التسليمات (OUT) لهذا الفرع';
  if (ordersEl) ordersEl.textContent = stats.orderCount;
  if (booksEl) booksEl.textContent = stats.bookTypesCount;
  if (copiesEl) copiesEl.textContent = stats.totalCopies;

  if (!listEl) return;

  if (stats.books.length === 0) {
    listEl.innerHTML = '';
    emptyEl?.classList.remove('hidden');
    return;
  }

  const visibleBooks = stats.books.filter(branchDetailBookPassesFilter);

  if (visibleBooks.length === 0) {
    listEl.innerHTML = pageFilterEmptyMessage();
    emptyEl?.classList.add('hidden');
    return;
  }

  emptyEl?.classList.add('hidden');
  listEl.innerHTML = visibleBooks.map((book, i) => `
    <div class="flex items-center justify-between gap-3 glass rounded-xl px-4 py-3">
      <div class="min-w-0 flex-1">
        <p class="text-xs text-slate-400 mb-0.5">#${i + 1}</p>
        <p class="font-medium text-sm truncate">${escapeHtml(book.title)}</p>
        <p class="text-xs text-indigo-600 mt-0.5">📦 ${escapeHtml(book.groupName)} · ${book.itemType === 'kit' ? 'كت' : 'كتاب'}</p>
      </div>
      <div class="text-left shrink-0">
        <p class="text-xs text-slate-400">المُسلَّم</p>
        <p class="text-xl font-bold text-rose-600">${book.quantity}</p>
      </div>
    </div>
  `).join('');
}

function getBooksByGroup(groupId) {
  return books.filter(b => b.groupId === groupId);
}

function getKitsByType(kitType) {
  return kits.filter(k => k.kitType === kitType);
}

function isKitDuplicateInType(kitType, title, excludeId = null) {
  const type = normalizeKitType(kitType);
  const key = title.toLowerCase();
  return kits.some(k => k.kitType === type && k.title.toLowerCase() === key && k.id !== excludeId);
}

function isBookDuplicateInGroup(groupId, title, excludeId = null) {
  const key = title.toLowerCase();
  return books.some(b => b.groupId === groupId && b.title.toLowerCase() === key && b.id !== excludeId);
}

function getTotalStock() {
  return books.reduce((sum, b) => sum + b.stock, 0) + kits.reduce((sum, k) => sum + k.stock, 0);
}

function getTotalInOut() {
  let totalIn = 0, totalOut = 0;
  transactions.forEach(tx => {
    if (tx.type === 'IN') totalIn += tx.quantity;
    else totalOut += tx.quantity;
  });
  return { totalIn, totalOut };
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function normalizeFilterText(text) {
  return String(text ?? '').trim().toLowerCase();
}

function getActiveSectionName() {
  const active = document.querySelector('.section.active');
  if (!active) return 'dashboard';
  return active.id.replace('section-', '');
}

function hasActiveFilters() {
  return !!(pageFilters.groupId || pageFilters.itemKey || pageFilters.branchId);
}

function bookPassesFilter(book) {
  if (pageFilters.groupId && book.groupId !== pageFilters.groupId) return false;
  if (pageFilters.itemKey?.startsWith('book:')) {
    return pageFilters.itemKey === `book:${book.id}`;
  }
  if (pageFilters.itemKey?.startsWith('kit:')) return false;
  return true;
}

function kitPassesFilter(kit) {
  if (pageFilters.groupId) return false;
  if (pageFilters.itemKey?.startsWith('kit:')) {
    return pageFilters.itemKey === `kit:${kit.id}`;
  }
  if (pageFilters.itemKey?.startsWith('book:')) return false;
  return true;
}

function groupPassesFilter(group) {
  if (pageFilters.groupId && group.id !== pageFilters.groupId) return false;
  if (pageFilters.itemKey?.startsWith('book:')) {
    const book = getBookById(pageFilters.itemKey.slice(5));
    return book?.groupId === group.id;
  }
  if (pageFilters.itemKey?.startsWith('kit:')) return false;
  return true;
}

function txPassesFilter(tx) {
  if (pageFilters.groupId) {
    if (getTxItemType(tx) === 'kit') return false;
    if (tx.groupId !== pageFilters.groupId) return false;
  }
  if (pageFilters.branchId) {
    const branch = getBranchById(pageFilters.branchId);
    if (!branch) return false;
    if (tx.branchId !== pageFilters.branchId && tx.branch !== branch.name) return false;
  }
  if (pageFilters.itemKey) {
    const [type, id] = pageFilters.itemKey.split(':');
    if (type === 'book' && tx.bookId !== id) return false;
    if (type === 'kit' && tx.kitId !== id) return false;
  }
  return true;
}

function branchPassesFilter(branch) {
  if (pageFilters.branchId && branch.id !== pageFilters.branchId) return false;
  return true;
}

function branchDetailBookPassesFilter(book) {
  if (pageFilters.groupId && book.itemType !== 'kit') {
    const g = getGroupById(pageFilters.groupId);
    if (book.groupName !== g?.name && book.groupName !== getGroupName(pageFilters.groupId)) return false;
  }
  if (pageFilters.groupId && book.itemType === 'kit') return false;
  if (pageFilters.itemKey?.startsWith('book:')) {
    return book.itemType !== 'kit' && book.bookId === pageFilters.itemKey.slice(5);
  }
  if (pageFilters.itemKey?.startsWith('kit:')) {
    return book.itemType === 'kit' && book.kitId === pageFilters.itemKey.slice(5);
  }
  return true;
}

function getVisibleBooksForFilter(bookList) {
  return bookList.filter(bookPassesFilter);
}

function getVisibleKitsForFilter(kitList) {
  return kitList.filter(kitPassesFilter);
}

function pageFilterEmptyMessage() {
  return '<p class="text-slate-500 text-sm text-center py-6">لا توجد نتائج للفلتر المحدد</p>';
}

function getFilterSummaryText() {
  const parts = [];
  if (pageFilters.groupId) parts.push(getGroupById(pageFilters.groupId)?.name || 'مجموعة');
  if (pageFilters.itemKey) {
    const [type, id] = pageFilters.itemKey.split(':');
    if (type === 'book') parts.push(getBookById(id)?.title || 'كتاب');
    if (type === 'kit') parts.push(getKitById(id)?.title || 'كت');
  }
  if (pageFilters.branchId) parts.push(getBranchById(pageFilters.branchId)?.name || 'فرع');
  return parts.length ? `فلتر نشط: ${parts.join(' · ')}` : '';
}

function updatePageFilterUI() {
  const clearBtn = document.getElementById('page-filter-clear');
  const hint = document.getElementById('page-filter-hint');
  const active = hasActiveFilters();
  clearBtn?.classList.toggle('hidden', !active);
  if (hint) {
    hint.classList.toggle('hidden', !active);
    if (active) hint.textContent = getFilterSummaryText();
  }
}

function clearPageFilters() {
  pageFilters = { groupId: '', itemKey: '', branchId: '' };
  ['filter-group', 'filter-item', 'filter-branch'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  updatePageFilterUI();
  renderPageFilterBar();
  renderAll();
}

function renderPageFilterBar() {
  const section = getActiveSectionName();

  const showGroup = ['dashboard', 'groups', 'books', 'inventory', 'transaction', 'history', 'branch-detail'].includes(section);
  const showItem = ['dashboard', 'groups', 'books', 'kits', 'inventory', 'transaction', 'history', 'branch-detail'].includes(section);
  const showBranch = ['dashboard', 'branches', 'history'].includes(section);

  document.getElementById('filter-group-wrap')?.classList.toggle('hidden', !showGroup);
  document.getElementById('filter-item-wrap')?.classList.toggle('hidden', !showItem);
  document.getElementById('filter-branch-wrap')?.classList.toggle('hidden', !showBranch);

  const visibleCount = [showGroup, showItem, showBranch].filter(Boolean).length;
  const grid = document.getElementById('page-filter-grid');
  if (grid) {
    grid.className = `grid grid-cols-1 gap-2 md:gap-3${visibleCount >= 2 ? ' sm:grid-cols-2' : ''}${visibleCount >= 3 ? ' lg:grid-cols-3' : ''}`;
  }

  const groupSel = document.getElementById('filter-group');
  if (groupSel && showGroup) {
    const prev = pageFilters.groupId;
    groupSel.innerHTML = '<option value="">كل المجموعات</option>'
      + groups.map(g => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('');
    groupSel.value = prev && groups.some(g => g.id === prev) ? prev : '';
    pageFilters.groupId = groupSel.value;
  }

  const branchSel = document.getElementById('filter-branch');
  if (branchSel && showBranch) {
    const prev = pageFilters.branchId;
    branchSel.innerHTML = '<option value="">كل الفروع</option>'
      + branches.map(b => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');
    branchSel.value = prev && branches.some(b => b.id === prev) ? prev : '';
    pageFilters.branchId = branchSel.value;
  }

  const itemSel = document.getElementById('filter-item');
  if (itemSel && showItem) {
    const prev = pageFilters.itemKey;
    const booksForDropdown = pageFilters.groupId ? getBooksByGroup(pageFilters.groupId) : books;
    const itemLabel = section === 'kits' ? 'كل الكتات' : section === 'books' ? 'كل الكتب' : 'الكل';
    let html = `<option value="">${itemLabel}</option>`;

    if (section !== 'kits' && booksForDropdown.length) {
      html += '<optgroup label="📖 كتب">';
      booksForDropdown.forEach(b => {
        const gName = getGroupName(b.groupId);
        html += `<option value="book:${b.id}">${escapeHtml(gName)} — ${escapeHtml(b.title)}</option>`;
      });
      html += '</optgroup>';
    }

    if (section !== 'books' && kits.length) {
      html += '<optgroup label="📦 كتات">';
      kits.forEach(k => {
        html += `<option value="kit:${k.id}">${escapeHtml(k.kitType)} — ${escapeHtml(k.title)}</option>`;
      });
      html += '</optgroup>';
    }

    itemSel.innerHTML = html;
    const validItem = prev && itemSel.querySelector(`option[value="${CSS.escape(prev)}"]`);
    itemSel.value = validItem ? prev : '';
    pageFilters.itemKey = itemSel.value;
  }

  updatePageFilterUI();
}

function applyPageFilter() {
  renderAll();
}

function parseBatchBookLine(line, defaultStock) {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const pipeMatch = trimmed.match(/^(.+?)\s*[|،]\s*(\d+)\s*$/);
  if (pipeMatch) {
    return { title: pipeMatch[1].trim(), stock: parseInt(pipeMatch[2], 10) };
  }

  const commaMatch = trimmed.match(/^(.+?),\s*(\d+)\s*$/);
  if (commaMatch) {
    return { title: commaMatch[1].trim(), stock: parseInt(commaMatch[2], 10) };
  }

  return { title: trimmed, stock: defaultStock };
}

function addBooksToGroup(groupId, entries) {
  const seenInBatch = new Set();
  let added = 0;
  let skipped = 0;

  entries.forEach(({ title, stock }) => {
    const key = title.toLowerCase();
    if (!title || isBookDuplicateInGroup(groupId, title) || seenInBatch.has(key)) {
      skipped++;
      return;
    }
    if (isNaN(stock) || stock < 0) {
      skipped++;
      return;
    }
    books.push({ id: generateId(), title, stock, groupId });
    seenInBatch.add(key);
    added++;
  });

  return { added, skipped };
}

// ─── Render: Dashboard ───
function renderDashboard() {
  const { totalIn, totalOut } = getTotalInOut();
  document.getElementById('stat-total-stock').textContent = getTotalStock();
  document.getElementById('stat-total-in').textContent = totalIn;
  document.getElementById('stat-total-out').textContent = totalOut;
  document.getElementById('stat-books-count').textContent = books.length + kits.length;

  const booksList = document.getElementById('dashboard-books-list');
  if (books.length === 0 && kits.length === 0) {
    booksList.innerHTML = '<p class="text-slate-500">لا توجد كتب أو كتات مسجلة</p>';
  } else {
    const grouped = groups.map(g => {
      const gBooks = getVisibleBooksForFilter(getBooksByGroup(g.id));
      if (gBooks.length === 0) return '';
      return `
        <div class="mb-3">
          <p class="text-xs text-indigo-600 font-medium mb-1.5">📦 ${escapeHtml(g.name)}</p>
          ${gBooks.map(b => `
            <div class="flex justify-between items-center glass rounded-lg px-3 py-2 mb-1">
              <span class="truncate ml-2">📖 ${escapeHtml(b.title)}</span>
              <span class="font-semibold text-indigo-600 shrink-0">${b.stock}</span>
            </div>
          `).join('')}
        </div>
      `;
    }).join('');
    const kitsByType = KIT_TYPES.map(type => {
      const typeKits = getVisibleKitsForFilter(getKitsByType(type));
      if (typeKits.length === 0) return '';
      return `
        <div class="mb-3">
          <p class="text-xs text-violet-600 font-medium mb-1.5">🔧 ${escapeHtml(type)}</p>
          ${typeKits.map(k => `
            <div class="flex justify-between items-center glass rounded-lg px-3 py-2 mb-1">
              <span class="truncate ml-2">📦 ${escapeHtml(k.title)}</span>
              <span class="font-semibold text-violet-600 shrink-0">${k.stock}</span>
            </div>
          `).join('')}
        </div>
      `;
    }).join('');
    const ungroupedBooks = getVisibleBooksForFilter(
      books.filter(b => !b.groupId || !getGroupById(b.groupId))
    );
    const otherHtml = ungroupedBooks.length ? `
      <div class="mb-3">
        <p class="text-xs text-slate-400 font-medium mb-1.5">كتب أخرى</p>
        ${ungroupedBooks.map(b => `
          <div class="flex justify-between items-center glass rounded-lg px-3 py-2 mb-1">
            <span class="truncate ml-2">📖 ${escapeHtml(b.title)}</span>
            <span class="font-semibold text-indigo-600 shrink-0">${b.stock}</span>
          </div>
        `).join('')}
      </div>
    ` : '';
    booksList.innerHTML = grouped + kitsByType + otherHtml || (hasActiveFilters() ? pageFilterEmptyMessage() : '<p class="text-slate-500">لا توجد كتب أو كتات مسجلة</p>');
  }

  const recent = document.getElementById('dashboard-recent');
  const last5 = [...transactions].reverse().filter(txPassesFilter).slice(0, 5);
  if (last5.length === 0) {
    recent.innerHTML = hasActiveFilters() ? pageFilterEmptyMessage() : '<p class="text-slate-500">لا توجد عمليات بعد</p>';
  } else {
    recent.innerHTML = last5.map(tx => {
      const badge = tx.type === 'IN'
        ? '<span class="text-emerald-600 text-xs">استلام</span>'
        : '<span class="text-rose-600 text-xs">تسليم</span>';
      return `
        <div class="flex justify-between items-center glass rounded-lg px-3 py-2 text-xs">
          <span class="truncate ml-2">${escapeHtml(getTxItemTitle(tx))} — ${escapeHtml(tx.branch)}</span>
          <span>${badge} ×${tx.quantity}</span>
        </div>
      `;
    }).join('');
  }
}

// ─── Render: Groups ───
function renderGroupSelects() {
  const options = groups.map(g => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('');
  const defaultOption = '<option value="">-- اختر المجموعة --</option>';

  ['book-group', 'add-to-group-select', 'edit-book-group'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = el.value;
    el.innerHTML = defaultOption + options;
    if (prev && groups.some(g => g.id === prev)) el.value = prev;
  });
}

function renderKitTypeSelects() {
  const options = KIT_TYPES.map(t => `<option value="${t}">${t}</option>`).join('');
  const defaultOption = '<option value="">-- اختر النوع --</option>';

  ['kit-type', 'edit-kit-type'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = el.value;
    el.innerHTML = defaultOption + options;
    if (prev && KIT_TYPES.includes(prev)) el.value = prev;
  });
}

function renderGroups() {
  renderGroupSelects();
  renderKitTypeSelects();
  const container = document.getElementById('groups-list');
  if (!container) return;

  if (groups.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm">لا توجد مجموعات. أنشئ مجموعة Spark مثلاً وأضف الكتب جواها.</p>';
    return;
  }

  const html = groups.filter(groupPassesFilter).map(g => {
    const gBooks = getVisibleBooksForFilter(getBooksByGroup(g.id));
    if (hasActiveFilters() && gBooks.length === 0) return '';

    const booksHtml = gBooks.length === 0
      ? '<p class="text-xs text-slate-500 mr-3">لا توجد كتب في هذه المجموعة</p>'
      : gBooks.map(b => `
          <div class="flex justify-between items-center glass rounded-lg px-3 py-2 mr-3">
            <div>
              <p class="text-sm">${escapeHtml(b.title)}</p>
              <p class="text-xs text-slate-400">مخزون: <span class="text-indigo-600 font-semibold">${b.stock}</span></p>
            </div>
            <button data-delete-book="${b.id}" class="btn-delete-book text-rose-600 hover:text-rose-700 text-xs px-2 py-1 rounded-lg hover:bg-rose-500/10 transition">✕</button>
          </div>
        `).join('');

    return `
      <div class="glass rounded-xl p-4 border border-indigo-200">
        <div class="flex justify-between items-center mb-3">
          <h4 class="font-bold text-indigo-600 flex items-center gap-2">
            <span>📦</span> ${escapeHtml(g.name)}
            <span class="text-xs font-normal text-slate-400">(${gBooks.length} كتاب)</span>
          </h4>
          <button data-delete-group="${g.id}" class="text-rose-600 hover:text-rose-700 text-xs px-3 py-1.5 rounded-lg hover:bg-rose-500/10 transition">🗑 حذف المجموعة</button>
        </div>
        <div class="space-y-2">${booksHtml}</div>
      </div>
    `;
  }).filter(Boolean).join('');

  container.innerHTML = html || pageFilterEmptyMessage();
}

async function deleteGroup(id) {
  const groupBooks = getBooksByGroup(id);
  const hasTx = groupBooks.some(b => transactions.some(tx => tx.bookId === b.id));
  if (hasTx) {
    showToast('لا يمكن حذف مجموعة مرتبطة بعمليات مسجلة', 'error');
    return;
  }
  const group = getGroupById(id);
  if (!confirm(`حذف مجموعة "${group?.name}" وجميع كتبها؟`)) return;
  books = books.filter(b => b.groupId !== id);
  groups = groups.filter(g => g.id !== id);
  await saveAllData();
  renderAll();
  showToast('تم حذف المجموعة');
}

// ─── Render: Books ───
function renderBooks() {
  const container = document.getElementById('books-list');
  if (books.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm">لا توجد كتب. أنشئ مجموعة من تبويب المجموعات.</p>';
    return;
  }

  const bookRow = (b) => {
    const isEditing = b.id === editingBookId;
    return `
      <div class="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 glass rounded-xl px-4 py-4 ${isEditing ? 'ring-2 ring-indigo-400 bg-indigo-50/50' : ''}" data-book-row="${b.id}">
        <div class="min-w-0 flex-1">
          <p class="font-medium text-sm">${escapeHtml(b.title)}</p>
          <p class="text-xs text-slate-400 mt-0.5">المخزون: <span class="text-indigo-600 font-semibold">${b.stock}</span></p>
        </div>
        <div class="flex gap-2 w-full sm:w-auto sm:shrink-0 sm:mr-2">
          <button data-edit-book="${b.id}" class="btn-edit-book flex-1 sm:flex-none text-indigo-600 hover:text-indigo-800 text-sm px-4 py-3 sm:py-1.5 rounded-xl sm:rounded-lg bg-indigo-50 sm:bg-transparent hover:bg-indigo-100 transition touch-btn font-medium">✏️ تعديل</button>
          <button data-delete-book="${b.id}" class="btn-delete-book flex-1 sm:flex-none text-rose-600 hover:text-rose-700 text-sm px-4 py-3 sm:py-1.5 rounded-xl sm:rounded-lg bg-rose-50 sm:bg-transparent hover:bg-rose-100 transition touch-btn font-medium">🗑 حذف</button>
        </div>
      </div>
    `;
  };

  const sections = groups.map(g => {
    const gBooks = getVisibleBooksForFilter(getBooksByGroup(g.id));
    if (gBooks.length === 0) return '';
    return `
      <div class="mb-4">
        <p class="text-sm font-semibold text-indigo-600 mb-2">📦 ${escapeHtml(g.name)}</p>
        <div class="space-y-2 mr-2">
          ${gBooks.map(bookRow).join('')}
        </div>
      </div>
    `;
  }).join('');

  const ungrouped = getVisibleBooksForFilter(books.filter(b => !b.groupId || !getGroupById(b.groupId)));
  const otherSection = ungrouped.length ? `
    <div class="mb-4">
      <p class="text-sm font-semibold text-slate-400 mb-2">أخرى</p>
      <div class="space-y-2 mr-2">
        ${ungrouped.map(bookRow).join('')}
      </div>
    </div>
  ` : '';

  const html = sections + otherSection;
  container.innerHTML = html || pageFilterEmptyMessage();
}

function openBookEdit(id) {
  const book = getBookById(id);
  if (!book) return;

  editingBookId = id;
  renderGroupSelects();

  document.getElementById('edit-book-id').value = book.id;
  document.getElementById('edit-book-group').value = book.groupId || '';
  document.getElementById('edit-book-title').value = book.title;
  document.getElementById('edit-book-stock').value = book.stock;

  const panel = document.getElementById('book-edit-panel');
  panel.classList.remove('hidden');
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  renderBooks();
}

function closeBookEdit() {
  editingBookId = null;
  document.getElementById('book-edit-panel').classList.add('hidden');
  document.getElementById('form-edit-book').reset();
  renderBooks();
}

async function saveBookEdit(id, groupId, title, stock) {
  const book = getBookById(id);
  if (!book) return false;

  if (!groupId) { showToast('يرجى اختيار المجموعة', 'error'); return false; }
  if (!title) { showToast('يرجى إدخال عنوان الكتاب', 'error'); return false; }
  if (isNaN(stock) || stock < 0) { showToast('المخزون يجب أن يكون رقماً موجباً أو صفر', 'error'); return false; }

  if (isBookDuplicateInGroup(groupId, title, id)) {
    showToast('هذا العنوان موجود في المجموعة مسبقاً', 'error');
    return false;
  }

  const group = getGroupById(groupId);
  if (!group) { showToast('المجموعة غير صالحة', 'error'); return false; }

  book.groupId = groupId;
  book.title = title;
  book.stock = stock;

  transactions.forEach(tx => {
    if (tx.bookId === id) {
      tx.bookTitle = title;
      tx.groupId = groupId;
      tx.groupName = group.name;
    }
  });

  await saveAllData();
  return true;
}

async function deleteBook(id) {
  const hasTx = transactions.some(tx => tx.bookId === id);
  if (hasTx) {
    showToast('لا يمكن حذف كتاب مرتبط بعمليات مسجلة', 'error');
    return;
  }
  if (!confirm('هل أنت متأكد من حذف هذا الكتاب؟')) return;
  if (editingBookId === id) closeBookEdit();
  books = books.filter(b => b.id !== id);
  await saveAllData();
  renderAll();
  showToast('تم حذف الكتاب');
}

// ─── Render: Kits ───
function renderKits() {
  renderKitTypeSelects();
  const container = document.getElementById('kits-list');
  if (!container) return;

  if (kits.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm">لا توجد كتات. أضف كتات من نوع Arduino أو IOT.</p>';
    return;
  }

  const kitRow = (k) => {
    const isEditing = k.id === editingKitId;
    return `
      <div class="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 glass rounded-xl px-4 py-4 ${isEditing ? 'ring-2 ring-violet-400 bg-violet-50/50' : ''}" data-kit-row="${k.id}">
        <div class="min-w-0 flex-1">
          <p class="font-medium text-sm">${escapeHtml(k.title)}</p>
          <p class="text-xs text-slate-400 mt-0.5">${escapeHtml(k.kitType)} · مخزون: <span class="text-violet-600 font-semibold">${k.stock}</span></p>
        </div>
        <div class="flex gap-2 w-full sm:w-auto sm:shrink-0 sm:mr-2">
          <button data-edit-kit="${k.id}" class="btn-edit-kit flex-1 sm:flex-none text-violet-600 hover:text-violet-800 text-sm px-4 py-3 sm:py-1.5 rounded-xl sm:rounded-lg bg-violet-50 sm:bg-transparent hover:bg-violet-100 transition touch-btn font-medium">✏️ تعديل</button>
          <button data-delete-kit="${k.id}" class="btn-delete-kit flex-1 sm:flex-none text-rose-600 hover:text-rose-700 text-sm px-4 py-3 sm:py-1.5 rounded-xl sm:rounded-lg bg-rose-50 sm:bg-transparent hover:bg-rose-100 transition touch-btn font-medium">🗑 حذف</button>
        </div>
      </div>
    `;
  };

  const sections = KIT_TYPES.map(type => {
    const typeKits = getVisibleKitsForFilter(getKitsByType(type));
    if (typeKits.length === 0) return '';
    return `
      <div class="mb-4">
        <p class="text-sm font-semibold text-violet-600 mb-2">🔧 ${escapeHtml(type)}</p>
        <div class="space-y-2 mr-2">
          ${typeKits.map(kitRow).join('')}
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = sections || pageFilterEmptyMessage();
}

function openKitEdit(id) {
  const kit = getKitById(id);
  if (!kit) return;

  editingKitId = id;
  renderKitTypeSelects();

  document.getElementById('edit-kit-id').value = kit.id;
  document.getElementById('edit-kit-type').value = kit.kitType || 'Arduino';
  document.getElementById('edit-kit-title').value = kit.title;
  document.getElementById('edit-kit-stock').value = kit.stock;

  const panel = document.getElementById('kit-edit-panel');
  panel.classList.remove('hidden');
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  renderKits();
}

function closeKitEdit() {
  editingKitId = null;
  document.getElementById('kit-edit-panel').classList.add('hidden');
  document.getElementById('form-edit-kit').reset();
  renderKits();
}

async function saveKitEdit(id, kitType, title, stock) {
  const kit = getKitById(id);
  if (!kit) return false;

  const type = normalizeKitType(kitType);
  if (!KIT_TYPES.includes(type)) { showToast('يرجى اختيار نوع صالح (Arduino أو IOT)', 'error'); return false; }
  if (!title) { showToast('يرجى إدخال اسم الكت', 'error'); return false; }
  if (isNaN(stock) || stock < 0) { showToast('المخزون يجب أن يكون رقماً موجباً أو صفر', 'error'); return false; }

  if (isKitDuplicateInType(type, title, id)) {
    showToast('اسم الكت موجود في هذا النوع مسبقاً', 'error');
    return false;
  }

  kit.kitType = type;
  kit.title = title;
  kit.stock = stock;

  transactions.forEach(tx => {
    if (tx.kitId === id) {
      tx.kitTitle = title;
      tx.kitType = type;
    }
  });

  await saveAllData();
  return true;
}

async function deleteKit(id) {
  const hasTx = transactions.some(tx => tx.kitId === id);
  if (hasTx) {
    showToast('لا يمكن حذف كت مرتبط بعمليات مسجلة', 'error');
    return;
  }
  if (!confirm('هل أنت متأكد من حذف هذا الكت؟')) return;
  if (editingKitId === id) closeKitEdit();
  kits = kits.filter(k => k.id !== id);
  await saveAllData();
  renderAll();
  showToast('تم حذف الكت');
}

// ─── Render: Inventory (جرد) ───
function captureInventoryCounts() {
  document.querySelectorAll('#inventory-list input[data-inventory-qty]').forEach(input => {
    inventoryCounts[input.dataset.inventoryQty] = input.value;
  });
}

function getInventoryDiff(item, isKit = false) {
  const raw = inventoryCounts[item.id];
  if (raw === undefined || raw === '') return null;
  const physical = parseInt(raw, 10);
  if (isNaN(physical)) return null;
  return physical - item.stock;
}

function renderInventoryDiffBadge(item, isKit = false) {
  const diff = getInventoryDiff(item, isKit);
  if (diff === null) {
    return '<span class="text-xs text-slate-400">—</span>';
  }
  if (diff === 0) {
    return '<span class="text-xs font-medium text-emerald-600 bg-emerald-50 px-2 py-1 rounded-full">✓ مطابق</span>';
  }
  const sign = diff > 0 ? '+' : '';
  const color = diff > 0 ? 'text-amber-600 bg-amber-50' : 'text-rose-600 bg-rose-50';
  return `<span class="text-xs font-bold ${color} px-2 py-1 rounded-full">${sign}${diff}</span>`;
}

function updateInventorySummary() {
  let matched = 0;
  let mismatch = 0;
  let pending = 0;

  [...books, ...kits].forEach(item => {
    const diff = getInventoryDiff(item);
    if (diff === null) pending++;
    else if (diff === 0) matched++;
    else mismatch++;
  });

  const matchedEl = document.getElementById('inventory-stat-matched');
  const mismatchEl = document.getElementById('inventory-stat-mismatch');
  const pendingEl = document.getElementById('inventory-stat-pending');
  if (matchedEl) matchedEl.textContent = matched;
  if (mismatchEl) mismatchEl.textContent = mismatch;
  if (pendingEl) pendingEl.textContent = pending;
}

function renderInventory() {
  const container = document.getElementById('inventory-list');
  if (!container) return;

  captureInventoryCounts();

  if (books.length === 0 && kits.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm text-center py-8">لا توجد كتب أو كتات للجرد</p>';
    updateInventorySummary();
    return;
  }

  const renderInventoryItem = (item, isKit) => {
    const savedVal = inventoryCounts[item.id] ?? '';
    const stockClass = isKit ? 'text-violet-600' : 'text-indigo-600';
    const ringClass = isKit ? 'focus:ring-violet-400/50' : 'focus:ring-indigo-400/50';
    const icon = isKit ? '📦' : '📖';
    return `
      <div class="glass rounded-xl p-3 md:p-4 border border-slate-100" data-inventory-row="${item.id}">
        <p class="font-medium text-sm mb-3">${icon} ${escapeHtml(item.title)}</p>
        <div class="grid grid-cols-3 gap-2 md:gap-4 items-end">
          <div class="text-center bg-slate-50 rounded-xl px-2 py-2.5">
            <p class="text-[10px] md:text-xs text-slate-400 mb-1">المسجل في النظام</p>
            <p class="text-xl md:text-2xl font-bold ${stockClass}">${item.stock}</p>
          </div>
          <div>
            <label class="block text-[10px] md:text-xs text-slate-400 mb-1 text-center">العدد قدامك</label>
            <input type="number" min="0" inputmode="numeric"
              data-inventory-qty="${item.id}"
              value="${escapeHtml(savedVal)}"
              placeholder="0"
              class="w-full glass rounded-xl px-2 py-2.5 text-center text-lg font-semibold bg-white border border-slate-200 outline-none focus:ring-2 ${ringClass}" />
          </div>
          <div class="text-center bg-slate-50 rounded-xl px-2 py-2.5">
            <p class="text-[10px] md:text-xs text-slate-400 mb-1">الفرق</p>
            <div class="inventory-diff-display min-h-[2rem] flex items-center justify-center">${renderInventoryDiffBadge(item, isKit)}</div>
          </div>
        </div>
      </div>
    `;
  };

  const rows = [];
  groups.forEach(group => {
    const gBooks = getBooksByGroup(group.id);
    if (gBooks.length === 0) return;

    const visibleBooks = (inventoryShowMismatchOnly
      ? gBooks.filter(book => {
        const diff = getInventoryDiff(book);
        return diff !== null && diff !== 0;
      })
      : gBooks).filter(bookPassesFilter);

    if (visibleBooks.length === 0) return;

    rows.push(`
      <div class="mb-4">
        <h4 class="text-sm font-semibold text-indigo-600 mb-2 px-1">📦 ${escapeHtml(group.name)} — كتب</h4>
        <div class="space-y-2">
          ${visibleBooks.map(book => renderInventoryItem(book, false)).join('')}
        </div>
      </div>
    `);
  });

  KIT_TYPES.forEach(type => {
    const typeKits = getKitsByType(type);
    if (typeKits.length === 0) return;

    const visibleKits = (inventoryShowMismatchOnly
      ? typeKits.filter(kit => {
        const diff = getInventoryDiff(kit, true);
        return diff !== null && diff !== 0;
      })
      : typeKits).filter(kitPassesFilter);

    if (visibleKits.length === 0) return;

    rows.push(`
      <div class="mb-4">
        <h4 class="text-sm font-semibold text-violet-600 mb-2 px-1">🔧 ${escapeHtml(type)} — كتات</h4>
        <div class="space-y-2">
          ${visibleKits.map(kit => renderInventoryItem(kit, true)).join('')}
        </div>
      </div>
    `);
  });

  if (rows.length === 0 && inventoryShowMismatchOnly && !hasActiveFilters()) {
    container.innerHTML = '<p class="text-emerald-600 text-sm text-center py-8">لا توجد فروقات — كل المدخل مطابق أو لم يُجرَ جرد بعد</p>';
  } else if (rows.length === 0 && hasActiveFilters()) {
    container.innerHTML = pageFilterEmptyMessage();
  } else {
    container.innerHTML = rows.join('');
  }

  updateInventorySummary();
}

function onInventoryInput(e) {
  const input = e.target.closest('[data-inventory-qty]');
  if (!input) return;

  inventoryCounts[input.dataset.inventoryQty] = input.value;
  const item = getBookById(input.dataset.inventoryQty) || getKitById(input.dataset.inventoryQty);
  if (!item) return;

  const row = input.closest('[data-inventory-row]');
  const diffEl = row?.querySelector('.inventory-diff-display');
  if (diffEl) diffEl.innerHTML = renderInventoryDiffBadge(item, !!getKitById(item.id));
  updateInventorySummary();
}

async function applyInventoryCounts() {
  const updates = [];
  books.forEach(book => {
    const raw = inventoryCounts[book.id];
    if (raw === undefined || raw === '') return;
    const physical = parseInt(raw, 10);
    if (isNaN(physical) || physical < 0) return;
    if (physical !== book.stock) {
      updates.push({ item: book, physical, label: 'كتاب' });
    }
  });
  kits.forEach(kit => {
    const raw = inventoryCounts[kit.id];
    if (raw === undefined || raw === '') return;
    const physical = parseInt(raw, 10);
    if (isNaN(physical) || physical < 0) return;
    if (physical !== kit.stock) {
      updates.push({ item: kit, physical, label: 'كت' });
    }
  });

  if (updates.length === 0) {
    showToast('لا توجد تغييرات — اكتب الأعداد أو كل شيء مطابق', 'error');
    return;
  }

  const list = updates.slice(0, 3).map(u => `${u.label} ${u.item.title}: ${u.item.stock} ← ${u.physical}`).join('\n');
  const more = updates.length > 3 ? `\n... و${updates.length - 3} عنصر آخر` : '';
  if (!confirm(`تحديث مخزون ${updates.length} عنصر؟\n\n${list}${more}`)) return;

  updates.forEach(({ item, physical }) => {
    item.stock = physical;
  });

  await saveAllData();
  inventoryCounts = {};
  renderAll();
  showToast(`تم تحديث مخزون ${updates.length} عنصر حسب الجرد`);
}

function clearInventoryCounts() {
  inventoryCounts = {};
  renderInventory();
  showToast('تم مسح أرقام الجرد');
}

// ─── Render: Branches ───
function renderBranches() {
  const container = document.getElementById('branches-list');
  if (branches.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm">لا توجد فروع. أضف فرعاً جديداً أعلاه.</p>';
    return;
  }
  const visible = branches.filter(branchPassesFilter);
  if (visible.length === 0) {
    container.innerHTML = pageFilterEmptyMessage();
    return;
  }
  container.innerHTML = visible.map(b => {
    const stats = getBranchDeliveryStats(b.id);
    return `
      <div class="inline-flex items-center gap-1 glass rounded-full pl-3 pr-1 py-1 text-sm border border-transparent hover:border-indigo-200 hover:bg-indigo-50/50 transition">
        <button type="button" data-view-branch="${b.id}" class="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-full hover:text-indigo-700 transition text-right" title="عرض تفاصيل الفرع">
          <span>🏢</span>
          <span class="font-medium">${escapeHtml(b.name)}</span>
          ${stats.orderCount > 0 ? `<span class="text-[10px] text-slate-400">(${stats.orderCount} طلب)</span>` : ''}
        </button>
        <button type="button" data-delete-branch="${b.id}" class="btn-delete-branch text-rose-600 hover:text-rose-700 text-xs w-7 h-7 rounded-full hover:bg-rose-50 transition shrink-0" title="حذف">✕</button>
      </div>
    `;
  }).join('');
}

async function deleteBranch(id) {
  if (!confirm('هل أنت متأكد من حذف هذا الفرع؟')) return;
  branches = branches.filter(b => b.id !== id);
  if (viewingBranchId === id) {
    viewingBranchId = null;
    switchSection('branches');
  }
  await saveAllData();
  renderAll();
  showToast('تم حذف الفرع');
}

// ─── Render: Transaction Form ───
function captureTxFormState() {
  const state = { groups: {}, books: {}, kitTypes: {}, kits: {} };
  document.querySelectorAll('#tx-groups-books-panel input[data-tx-group]').forEach(cb => {
    state.groups[cb.dataset.txGroup] = cb.checked;
  });
  document.querySelectorAll('#tx-groups-books-panel input[data-tx-book]').forEach(cb => {
    const id = cb.dataset.txBook;
    const qtyEl = document.querySelector(`input[data-tx-qty="${id}"]`);
    state.books[id] = { checked: cb.checked, qty: qtyEl?.value || '1' };
  });
  document.querySelectorAll('#tx-kits-panel input[data-tx-kit-type]').forEach(cb => {
    state.kitTypes[cb.dataset.txKitType] = cb.checked;
  });
  document.querySelectorAll('#tx-kits-panel input[data-tx-kit]').forEach(cb => {
    const id = cb.dataset.txKit;
    const qtyEl = document.querySelector(`input[data-tx-kit-qty="${id}"]`);
    state.kits[id] = { checked: cb.checked, qty: qtyEl?.value || '1' };
  });
  return state;
}

function getSelectedTxItems() {
  const items = [];
  document.querySelectorAll('#tx-groups-books-panel input[data-tx-book]:checked').forEach(cb => {
    const bookId = cb.dataset.txBook;
    const qtyEl = document.querySelector(`input[data-tx-qty="${bookId}"]`);
    const quantity = parseInt(qtyEl?.value, 10);
    if (!isNaN(quantity) && quantity > 0) {
      items.push({ itemType: 'book', id: bookId, quantity });
    }
  });
  document.querySelectorAll('#tx-kits-panel input[data-tx-kit]:checked').forEach(cb => {
    const kitId = cb.dataset.txKit;
    const qtyEl = document.querySelector(`input[data-tx-kit-qty="${kitId}"]`);
    const quantity = parseInt(qtyEl?.value, 10);
    if (!isNaN(quantity) && quantity > 0) {
      items.push({ itemType: 'kit', id: kitId, quantity });
    }
  });
  return items;
}

function renderTransactionGroupsBooks(preserveState = null) {
  const panel = document.getElementById('tx-groups-books-panel');
  if (!panel) return;

  const state = preserveState || captureTxFormState();

  if (groups.length === 0) {
    panel.innerHTML = '<p class="text-slate-400 text-sm text-center py-4">لا توجد مجموعات — أضف مجموعة أولاً</p>';
    updateStockHint();
    return;
  }

  panel.innerHTML = groups.map(g => {
    const gBooks = getVisibleBooksForFilter(getBooksByGroup(g.id));
    if (hasActiveFilters() && gBooks.length === 0) return '';
    const groupChecked = state.groups[g.id] ? 'checked' : '';
    const booksHtml = gBooks.length === 0
      ? '<p class="text-xs text-slate-400 mr-8 py-2">لا توجد كتب في هذه المجموعة</p>'
      : gBooks.map(b => {
          const bookState = state.books[b.id] || {};
          const checked = bookState.checked ? 'checked' : '';
          const qty = bookState.qty ?? '1';
          const qtyDisabled = bookState.checked ? '' : 'disabled';
          return `
            <div class="flex items-center gap-2 mr-6 sm:mr-8 py-2 border-t border-slate-100 first:border-0">
              <input type="checkbox" data-tx-book="${b.id}" data-tx-book-group="${g.id}" ${checked}
                class="accent-indigo-500 w-5 h-5 shrink-0" />
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium truncate">${escapeHtml(b.title)}</p>
                <p class="text-xs text-slate-400">مخزون: <span class="text-indigo-600 font-semibold">${b.stock}</span></p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <label class="text-xs text-slate-500">العدد</label>
                <input type="number" data-tx-qty="${b.id}" min="1" value="${qty}" ${qtyDisabled}
                  class="w-16 sm:w-20 glass rounded-lg px-2 py-2 text-sm text-center bg-white border border-slate-200 outline-none focus:ring-2 focus:ring-indigo-400/50 disabled:opacity-40 disabled:bg-slate-50" />
              </div>
            </div>
          `;
        }).join('');

    return `
      <div class="rounded-xl border border-slate-200 overflow-hidden" data-tx-group-block="${g.id}">
        <label class="flex items-center gap-3 cursor-pointer bg-indigo-50/60 px-3 py-3 hover:bg-indigo-50 transition touch-btn">
          <input type="checkbox" data-tx-group="${g.id}" ${groupChecked} class="accent-indigo-600 w-5 h-5 shrink-0" />
          <span class="font-semibold text-sm text-indigo-700">📦 ${escapeHtml(g.name)}</span>
          <span class="text-xs text-slate-400 mr-auto">(${gBooks.length} كتاب)</span>
        </label>
        <div class="px-2 pb-2 bg-white/50">${booksHtml}</div>
      </div>
    `;
  }).filter(Boolean).join('') || (hasActiveFilters() ? pageFilterEmptyMessage() : '');

  updateStockHint();
}

function renderTransactionKits(preserveState = null) {
  const panel = document.getElementById('tx-kits-panel');
  if (!panel) return;

  const state = preserveState || captureTxFormState();

  panel.innerHTML = KIT_TYPES.map(type => {
    const typeKits = getVisibleKitsForFilter(getKitsByType(type));
    if (hasActiveFilters() && typeKits.length === 0) return '';
    const typeChecked = state.kitTypes[type] ? 'checked' : '';
    const kitsHtml = typeKits.length === 0
      ? '<p class="text-xs text-slate-400 mr-8 py-2">لا توجد كتات من هذا النوع</p>'
      : typeKits.map(k => {
          const kitState = state.kits[k.id] || {};
          const checked = kitState.checked ? 'checked' : '';
          const qty = kitState.qty ?? '1';
          const qtyDisabled = kitState.checked ? '' : 'disabled';
          return `
            <div class="flex items-center gap-2 mr-6 sm:mr-8 py-2 border-t border-slate-100 first:border-0">
              <input type="checkbox" data-tx-kit="${k.id}" data-tx-kit-type="${type}" ${checked}
                class="accent-violet-500 w-5 h-5 shrink-0" />
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium truncate">${escapeHtml(k.title)}</p>
                <p class="text-xs text-slate-400">مخزون: <span class="text-violet-600 font-semibold">${k.stock}</span></p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <label class="text-xs text-slate-500">العدد</label>
                <input type="number" data-tx-kit-qty="${k.id}" min="1" value="${qty}" ${qtyDisabled}
                  class="w-16 sm:w-20 glass rounded-lg px-2 py-2 text-sm text-center bg-white border border-slate-200 outline-none focus:ring-2 focus:ring-violet-400/50 disabled:opacity-40 disabled:bg-slate-50" />
              </div>
            </div>
          `;
        }).join('');

    return `
      <div class="rounded-xl border border-slate-200 overflow-hidden" data-tx-kit-type-block="${type}">
        <label class="flex items-center gap-3 cursor-pointer bg-violet-50/60 px-3 py-3 hover:bg-violet-50 transition touch-btn">
          <input type="checkbox" data-tx-kit-type="${type}" ${typeChecked} class="accent-violet-600 w-5 h-5 shrink-0" />
          <span class="font-semibold text-sm text-violet-700">🔧 ${escapeHtml(type)}</span>
          <span class="text-xs text-slate-400 mr-auto">(${typeKits.length} كت)</span>
        </label>
        <div class="px-2 pb-2 bg-white/50">${kitsHtml}</div>
      </div>
    `;
  }).filter(Boolean).join('') || (hasActiveFilters() ? pageFilterEmptyMessage() : '');

  updateStockHint();
}

function renderTransactionDropdowns() {
  const branchSelect = document.getElementById('tx-branch');
  const prevBranch = branchSelect?.value;
  const prevState = captureTxFormState();

  renderTransactionGroupsBooks(prevState);
  renderTransactionKits(prevState);

  if (!branchSelect) return;
  branchSelect.innerHTML = '<option value="">-- اختر الفرع --</option>' +
    branches.map(b => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');

  if (prevBranch && branches.some(b => b.id === prevBranch)) branchSelect.value = prevBranch;
}

function onTxPanelChange(e) {
  const groupCb = e.target.closest('input[data-tx-group]');
  if (groupCb) {
    const groupId = groupCb.dataset.txGroup;
    const checked = groupCb.checked;
    document.querySelectorAll(`input[data-tx-book-group="${groupId}"]`).forEach(bookCb => {
      bookCb.checked = checked;
      const qtyInput = document.querySelector(`input[data-tx-qty="${bookCb.dataset.txBook}"]`);
      if (qtyInput) {
        qtyInput.disabled = !checked;
        if (checked && (!qtyInput.value || parseInt(qtyInput.value, 10) < 1)) qtyInput.value = '1';
      }
    });
    updateStockHint();
    return;
  }

  const bookCb = e.target.closest('input[data-tx-book]');
  if (bookCb) {
    const bookId = bookCb.dataset.txBook;
    const groupId = bookCb.dataset.txBookGroup;
    const qtyInput = document.querySelector(`input[data-tx-qty="${bookId}"]`);
    if (qtyInput) {
      qtyInput.disabled = !bookCb.checked;
      if (bookCb.checked && (!qtyInput.value || parseInt(qtyInput.value, 10) < 1)) qtyInput.value = '1';
    }
    syncGroupCheckbox(groupId);
    updateStockHint();
    return;
  }

  if (e.target.matches('input[data-tx-qty]') || e.target.matches('input[data-tx-kit-qty]')) {
    updateStockHint();
  }
}

function onTxKitsPanelChange(e) {
  const kitCb = e.target.closest('input[data-tx-kit]');
  if (kitCb) {
    const kitId = kitCb.dataset.txKit;
    const kitType = kitCb.dataset.txKitType;
    const qtyInput = document.querySelector(`input[data-tx-kit-qty="${kitId}"]`);
    if (qtyInput) {
      qtyInput.disabled = !kitCb.checked;
      if (kitCb.checked && (!qtyInput.value || parseInt(qtyInput.value, 10) < 1)) qtyInput.value = '1';
    }
    syncKitTypeCheckbox(kitType);
    updateStockHint();
    return;
  }

  const typeCb = e.target.closest('input[data-tx-kit-type]');
  if (typeCb && !typeCb.dataset.txKit) {
    const kitType = typeCb.dataset.txKitType;
    const checked = typeCb.checked;
    document.querySelectorAll(`input[data-tx-kit][data-tx-kit-type="${kitType}"]`).forEach(kitCb => {
      kitCb.checked = checked;
      const qtyInput = document.querySelector(`input[data-tx-kit-qty="${kitCb.dataset.txKit}"]`);
      if (qtyInput) {
        qtyInput.disabled = !checked;
        if (checked && (!qtyInput.value || parseInt(qtyInput.value, 10) < 1)) qtyInput.value = '1';
      }
    });
    updateStockHint();
    return;
  }

  if (e.target.matches('input[data-tx-kit-qty]')) {
    updateStockHint();
  }
}

function syncKitTypeCheckbox(kitType) {
  const kitCbs = document.querySelectorAll(`input[data-tx-kit][data-tx-kit-type="${kitType}"]`);
  const typeCb = document.querySelector(`input[data-tx-kit-type="${kitType}"]:not([data-tx-kit])`);
  if (!typeCb || !kitCbs.length) return;
  const allChecked = [...kitCbs].every(cb => cb.checked);
  const someChecked = [...kitCbs].some(cb => cb.checked);
  typeCb.checked = allChecked;
  typeCb.indeterminate = someChecked && !allChecked;
}

function syncGroupCheckbox(groupId) {
  const bookCbs = document.querySelectorAll(`input[data-tx-book-group="${groupId}"]`);
  const groupCb = document.querySelector(`input[data-tx-group="${groupId}"]`);
  if (!groupCb || !bookCbs.length) return;
  const allChecked = [...bookCbs].every(cb => cb.checked);
  const someChecked = [...bookCbs].some(cb => cb.checked);
  groupCb.checked = allChecked;
  groupCb.indeterminate = someChecked && !allChecked;
}

function toggleSelectAllTx() {
  const booksPanel = document.getElementById('tx-groups-books-panel');
  const kitsPanel = document.getElementById('tx-kits-panel');
  const btn = document.getElementById('tx-expand-all');
  if (!booksPanel && !kitsPanel) return;

  const allBookCbs = booksPanel?.querySelectorAll('input[data-tx-book]') || [];
  const allKitCbs = kitsPanel?.querySelectorAll('input[data-tx-kit]') || [];
  const allSelected = [...allBookCbs, ...allKitCbs].every(cb => cb.checked);
  const select = !allSelected;

  booksPanel?.querySelectorAll('input[data-tx-group]').forEach(cb => { cb.checked = select; cb.indeterminate = false; });
  allBookCbs.forEach(cb => {
    cb.checked = select;
    const qtyInput = document.querySelector(`input[data-tx-qty="${cb.dataset.txBook}"]`);
    if (qtyInput) {
      qtyInput.disabled = !select;
      if (select) qtyInput.value = qtyInput.value || '1';
    }
  });

  kitsPanel?.querySelectorAll('input[data-tx-kit-type]:not([data-tx-kit])').forEach(cb => { cb.checked = select; cb.indeterminate = false; });
  allKitCbs.forEach(cb => {
    cb.checked = select;
    const qtyInput = document.querySelector(`input[data-tx-kit-qty="${cb.dataset.txKit}"]`);
    if (qtyInput) {
      qtyInput.disabled = !select;
      if (select) qtyInput.value = qtyInput.value || '1';
    }
  });

  if (btn) btn.textContent = allSelected ? 'تحديد الكل' : 'إلغاء الكل';
  updateStockHint();
}

function updateStockHint() {
  const type = document.querySelector('input[name="tx-type"]:checked')?.value;
  const hint = document.getElementById('tx-stock-hint');
  const countEl = document.getElementById('tx-books-selected-count');
  const items = getSelectedTxItems();

  if (items.length === 0) {
    hint?.classList.add('hidden');
    countEl?.classList.add('hidden');
    return;
  }

  const selectedGroups = new Set();
  let totalQty = 0;
  const insufficient = [];

  items.forEach(({ itemType, id, quantity }) => {
    const item = itemType === 'kit' ? getKitById(id) : getBookById(id);
    if (!item) return;
    if (itemType === 'kit') selectedGroups.add(item.kitType);
    else selectedGroups.add(item.groupId);
    totalQty += quantity;
    if (type === 'OUT' && quantity > item.stock) insufficient.push(item.title);
  });

  countEl?.classList.remove('hidden');
  countEl.textContent = `${items.length} عنصر — إجمالي العدد: ${totalQty}`;

  hint?.classList.remove('hidden');
  if (type === 'OUT' && insufficient.length > 0) {
    hint.textContent = `مخزون غير كافٍ: ${insufficient.slice(0, 3).join('، ')}${insufficient.length > 3 ? '...' : ''}`;
    hint.className = 'text-xs text-rose-600 mt-1 font-medium';
  } else if (type === 'OUT') {
    hint.textContent = 'سيُخصم العدد المحدد من مخزون كل عنصر';
    hint.className = 'text-xs text-amber-600 mt-1';
  } else {
    hint.textContent = 'سيُضاف العدد المحدد لمخزون كل عنصر';
    hint.className = 'text-xs text-slate-400 mt-1';
  }
}

// ─── Transaction Edit ───
function getTransactionById(id) {
  return transactions.find(t => t.id === id);
}

function getProjectedStockAfterUndo(tx) {
  const item = getTxItemType(tx) === 'kit' ? getKitById(tx.kitId) : getBookById(tx.bookId);
  if (!item) return 0;
  return tx.type === 'IN' ? item.stock - tx.quantity : item.stock + tx.quantity;
}

function undoTransactionEffect(tx) {
  const item = getTxItemType(tx) === 'kit' ? getKitById(tx.kitId) : getBookById(tx.bookId);
  if (!item) return;
  if (tx.type === 'IN') item.stock -= tx.quantity;
  else item.stock += tx.quantity;
}

function applyTransactionEffect(itemType, itemId, type, quantity) {
  const item = itemType === 'kit' ? getKitById(itemId) : getBookById(itemId);
  if (!item) return;
  if (type === 'IN') item.stock += quantity;
  else item.stock -= quantity;
}

function populateEditTxItemSelect(tx) {
  const select = document.getElementById('edit-tx-book');
  if (!select) return;

  const txType = getTxItemType(tx);
  const selectedValue = txType === 'kit' ? `kit:${tx.kitId}` : `book:${tx.bookId}`;

  let html = '<option value="">-- اختر العنصر --</option>';
  groups.forEach(g => {
    const gBooks = getBooksByGroup(g.id);
    if (gBooks.length) {
      html += `<optgroup label="📖 ${escapeHtml(g.name)}">`;
      gBooks.forEach(b => {
        html += `<option value="book:${b.id}"${selectedValue === `book:${b.id}` ? ' selected' : ''}>${escapeHtml(b.title)}</option>`;
      });
      html += '</optgroup>';
    }
  });
  KIT_TYPES.forEach(type => {
    const typeKits = getKitsByType(type);
    if (typeKits.length) {
      html += `<optgroup label="📦 ${type} — كتات">`;
      typeKits.forEach(k => {
        html += `<option value="kit:${k.id}"${selectedValue === `kit:${k.id}` ? ' selected' : ''}>${escapeHtml(k.title)}</option>`;
      });
      html += '</optgroup>';
    }
  });
  select.innerHTML = html;
}

function parseEditTxItemValue(value) {
  if (!value) return null;
  const [itemType, id] = value.split(':');
  if ((itemType !== 'book' && itemType !== 'kit') || !id) return null;
  return { itemType, id };
}

function populateEditTxBranchSelect(selectedBranchId) {
  const select = document.getElementById('edit-tx-branch');
  if (!select) return;

  select.innerHTML = '<option value="">-- اختر الفرع --</option>' +
    branches.map(b => `<option value="${b.id}"${b.id === selectedBranchId ? ' selected' : ''}>${escapeHtml(b.name)}</option>`).join('');
}

function updateEditTxStockHint() {
  const hint = document.getElementById('edit-tx-stock-hint');
  if (!hint || !editingTxId) return;

  const tx = getTransactionById(editingTxId);
  if (!tx) return;

  const parsed = parseEditTxItemValue(document.getElementById('edit-tx-book')?.value);
  const type = document.querySelector('input[name="edit-tx-type"]:checked')?.value;
  const quantity = parseInt(document.getElementById('edit-tx-quantity')?.value, 10);

  if (!parsed || !type) {
    hint.classList.add('hidden');
    return;
  }

  const item = parsed.itemType === 'kit' ? getKitById(parsed.id) : getBookById(parsed.id);
  let available = item?.stock ?? 0;
  if (item && getTxItemType(tx) === parsed.itemType) {
    const sameItem = parsed.itemType === 'kit' ? tx.kitId === parsed.id : tx.bookId === parsed.id;
    if (sameItem) available = getProjectedStockAfterUndo(tx);
  }

  hint.classList.remove('hidden');
  if (type === 'OUT') {
    const qty = !isNaN(quantity) && quantity > 0 ? quantity : 0;
    if (qty > available) {
      hint.textContent = `تنبيه: المخزون المتاح بعد التعديل ${available} — العدد المطلوب ${qty}`;
      hint.className = 'text-xs text-rose-600 mt-1 font-medium';
    } else {
      hint.textContent = `المخزون المتاح بعد التعديل: ${available}`;
      hint.className = 'text-xs text-amber-600 mt-1';
    }
  } else {
    hint.textContent = `المخزون الحالي: ${available} — سيُضاف العدد عند الحفظ`;
    hint.className = 'text-xs text-slate-400 mt-1';
  }
}

function openTxEdit(id) {
  const tx = getTransactionById(id);
  if (!tx) return;

  editingTxId = id;
  switchSection('history');

  document.getElementById('edit-tx-id').value = tx.id;
  populateEditTxItemSelect(tx);
  populateEditTxBranchSelect(tx.branchId);
  document.getElementById('edit-tx-quantity').value = tx.quantity;
  document.getElementById('edit-tx-person').value = tx.handledBy;
  document.getElementById('edit-tx-notes').value = tx.notes || '';

  const typeRadio = document.querySelector(`input[name="edit-tx-type"][value="${tx.type}"]`);
  if (typeRadio) typeRadio.checked = true;

  const panel = document.getElementById('tx-edit-panel');
  panel?.classList.remove('hidden');
  panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  updateEditTxStockHint();
  renderHistory();
}

function closeTxEdit() {
  editingTxId = null;
  document.getElementById('tx-edit-panel')?.classList.add('hidden');
  document.getElementById('form-edit-tx')?.reset();
  renderHistory();
}

async function saveTxEdit(id, itemValue, branchId, type, quantity, handledBy, notes) {
  const tx = getTransactionById(id);
  if (!tx) return false;

  const parsed = parseEditTxItemValue(itemValue);
  if (!parsed) { showToast('يرجى اختيار الكتاب أو الكت', 'error'); return false; }
  if (!branchId) { showToast('يرجى اختيار الفرع', 'error'); return false; }
  if (!handledBy) { showToast('يرجى إدخال اسم الشخص', 'error'); return false; }
  if (isNaN(quantity) || quantity <= 0) { showToast('العدد يجب أن يكون أكبر من صفر', 'error'); return false; }

  const item = parsed.itemType === 'kit' ? getKitById(parsed.id) : getBookById(parsed.id);
  const branch = branches.find(b => b.id === branchId);
  if (!item || !branch) { showToast('بيانات غير صالحة', 'error'); return false; }

  let availableStock = item.stock;
  if (getTxItemType(tx) === parsed.itemType) {
    const sameItem = parsed.itemType === 'kit' ? tx.kitId === parsed.id : tx.bookId === parsed.id;
    if (sameItem) availableStock = getProjectedStockAfterUndo(tx);
  }

  if (type === 'OUT' && quantity > availableStock) {
    showToast(`لا يمكن التسليم! المخزون المتاح ${availableStock} والمطلوب ${quantity}`, 'error');
    return false;
  }

  undoTransactionEffect(tx);

  tx.itemType = parsed.itemType;
  if (parsed.itemType === 'kit') {
    tx.kitId = item.id;
    tx.kitTitle = item.title;
    tx.kitType = item.kitType;
    tx.bookId = null;
    tx.bookTitle = '';
    tx.groupId = null;
    tx.groupName = '';
  } else {
    const group = getGroupById(item.groupId);
    tx.bookId = item.id;
    tx.bookTitle = item.title;
    tx.kitId = null;
    tx.kitTitle = '';
    tx.kitType = '';
    tx.groupId = group?.id || item.groupId;
    tx.groupName = group?.name || getGroupName(item.groupId);
  }
  tx.branchId = branch.id;
  tx.branch = branch.name;
  tx.type = type;
  tx.quantity = quantity;
  tx.handledBy = handledBy;
  tx.notes = notes || '';

  applyTransactionEffect(parsed.itemType, parsed.id, type, quantity);

  await saveAllData();
  return true;
}

async function deleteTx(id) {
  const tx = getTransactionById(id);
  if (!tx) return;

  const typeLabel = tx.type === 'IN' ? 'استلام' : 'تسليم';
  const itemTitle = getTxItemTitle(tx);
  const stockNote = tx.type === 'IN'
    ? `سيُخصم ${tx.quantity} من مخزون «${itemTitle}»`
    : `سيُرجع ${tx.quantity} لمخزون «${itemTitle}»`;

  if (!confirm(`حذف عملية ${typeLabel}؟\n${itemTitle} · ${tx.quantity} نسخة\n\n${stockNote}`)) return;

  if (editingTxId === id) closeTxEdit();

  undoTransactionEffect(tx);
  transactions = transactions.filter(t => t.id !== id);
  await saveAllData();
  renderAll();
  showToast('تم حذف العملية — المخزون رجع لأصله');
}

// ─── Render: History ───
function getTxBadge(isIn) {
  return isIn
    ? '<span class="inline-block px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 border border-emerald-200">استلام IN</span>'
    : '<span class="inline-block px-2.5 py-1 rounded-full text-xs font-medium bg-rose-100 text-rose-700 border border-rose-200">تسليم OUT</span>';
}

function renderHistory() {
  const tbody = document.getElementById('history-tbody');
  const empty = document.getElementById('history-empty');
  const cards = document.getElementById('history-cards');
  const emptyMobile = document.getElementById('history-empty-mobile');

  if (transactions.length === 0) {
    if (tbody) tbody.innerHTML = '';
    if (cards) cards.innerHTML = '';
    empty?.classList.remove('hidden');
    emptyMobile?.classList.remove('hidden');
    return;
  }

  empty?.classList.add('hidden');
  emptyMobile?.classList.add('hidden');
  const sorted = [...transactions].reverse().filter(txPassesFilter);

  if (sorted.length === 0) {
    if (tbody) tbody.innerHTML = '';
    if (cards) cards.innerHTML = hasActiveFilters() ? pageFilterEmptyMessage() : '';
    const noResultsMsg = hasActiveFilters()
      ? 'لا توجد نتائج للفلتر المحدد'
      : 'لا توجد عمليات مسجلة بعد';
    if (empty) {
      empty.textContent = noResultsMsg;
      empty.classList.remove('hidden');
    }
    if (emptyMobile) {
      emptyMobile.textContent = noResultsMsg;
      emptyMobile.classList.remove('hidden');
    }
    return;
  }

  if (tbody) {
    tbody.innerHTML = sorted.map((tx, i) => {
      const isIn = tx.type === 'IN';
      const badge = getTxBadge(isIn);
      const isEditing = tx.id === editingTxId;
      return `
        <tr class="border-b border-slate-100 hover:bg-slate-50 transition ${isEditing ? 'bg-indigo-50/60' : ''}">
          <td class="px-3 py-3 text-slate-400">${sorted.length - i}</td>
          <td class="px-3 py-3 whitespace-nowrap">${formatDate(tx.date)}</td>
          <td class="px-3 py-3 text-indigo-600">${escapeHtml(getTxCategoryLabel(tx))}</td>
          <td class="px-3 py-3">
            <span class="text-[10px] text-slate-400">${getTxItemType(tx) === 'kit' ? 'كت' : 'كتاب'}</span>
            ${escapeHtml(getTxItemTitle(tx))}
          </td>
          <td class="px-3 py-3">${escapeHtml(tx.branch)}</td>
          <td class="px-3 py-3">${escapeHtml(tx.handledBy)}</td>
          <td class="px-3 py-3">${badge}</td>
          <td class="px-3 py-3 font-semibold">${tx.quantity}</td>
          <td class="px-3 py-3 text-slate-400 max-w-[150px] truncate" title="${escapeHtml(tx.notes || '')}">${escapeHtml(tx.notes || '—')}</td>
          <td class="px-3 py-3">
            <div class="flex gap-1">
              <button type="button" data-edit-tx="${tx.id}" class="text-indigo-600 hover:text-indigo-800 text-xs font-medium px-2 py-1 rounded-lg hover:bg-indigo-50 transition">✏️ تعديل</button>
              <button type="button" data-delete-tx="${tx.id}" class="text-rose-600 hover:text-rose-800 text-xs font-medium px-2 py-1 rounded-lg hover:bg-rose-50 transition">🗑️ حذف</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  if (cards) {
    cards.innerHTML = sorted.map((tx, i) => {
      const isIn = tx.type === 'IN';
      const isEditing = tx.id === editingTxId;
      return `
        <div class="history-card glass rounded-2xl p-4 transition ${isEditing ? 'ring-2 ring-indigo-400 bg-indigo-50/50' : ''}">
          <div class="flex justify-between items-start gap-2 mb-3">
            <div>
              <p class="text-xs text-slate-400">#${sorted.length - i} · ${formatDate(tx.date)}</p>
              <p class="font-semibold text-sm mt-1">${escapeHtml(getTxItemTitle(tx))}</p>
              <p class="text-xs text-indigo-600 mt-0.5">${getTxItemType(tx) === 'kit' ? '🔧' : '📦'} ${escapeHtml(getTxCategoryLabel(tx))} · ${getTxItemType(tx) === 'kit' ? 'كت' : 'كتاب'}</p>
            </div>
            ${getTxBadge(isIn)}
          </div>
          <div class="grid grid-cols-2 gap-2 text-sm">
            <div class="bg-slate-50 rounded-lg px-3 py-2">
              <p class="text-xs text-slate-400">الفرع</p>
              <p class="font-medium truncate">${escapeHtml(tx.branch)}</p>
            </div>
            <div class="bg-slate-50 rounded-lg px-3 py-2">
              <p class="text-xs text-slate-400">العدد</p>
              <p class="font-bold text-indigo-600">${tx.quantity}</p>
            </div>
            <div class="col-span-2 bg-slate-50 rounded-lg px-3 py-2">
              <p class="text-xs text-slate-400">المستلم / المسلّم</p>
              <p class="font-medium">${escapeHtml(tx.handledBy)}</p>
            </div>
            ${tx.notes ? `
              <div class="col-span-2 bg-slate-50 rounded-lg px-3 py-2">
                <p class="text-xs text-slate-400">ملاحظات</p>
                <p class="text-sm">${escapeHtml(tx.notes)}</p>
              </div>
            ` : ''}
          </div>
          <div class="mt-3 flex gap-2">
            <button type="button" data-edit-tx="${tx.id}" class="flex-1 text-center text-indigo-600 hover:text-indigo-800 text-sm font-medium py-2.5 rounded-xl border border-indigo-200 hover:bg-indigo-50 transition">✏️ تعديل</button>
            <button type="button" data-delete-tx="${tx.id}" class="flex-1 text-center text-rose-600 hover:text-rose-800 text-sm font-medium py-2.5 rounded-xl border border-rose-200 hover:bg-rose-50 transition">🗑️ حذف</button>
          </div>
        </div>
      `;
    }).join('');
  }
}

function renderAll() {
  renderDashboard();
  renderGroups();
  renderBooks();
  renderKits();
  renderBranches();
  if (viewingBranchId) renderBranchDetail();
  renderInventory();
  renderTransactionDropdowns();
  renderHistory();
  renderPageFilterBar();
}

// ─── Event Listeners ───
function bindDataButtons(linkBtn, exportBtn, importBtn) {
  linkBtn?.addEventListener('click', () => {
    closeMobileMenu();
    if (jsonFileHandle) reopenLinkedFile();
    else linkDataFile();
  });
  exportBtn?.addEventListener('click', () => {
    closeMobileMenu();
    exportJsonData();
  });
  importBtn?.addEventListener('click', () => {
    triggerFileImport('input-import-json');
  });
}

function initEventListeners() {
  document.getElementById('sidebar-nav').addEventListener('click', e => {
    const btn = e.target.closest('[data-section]');
    if (btn) switchSection(btn.dataset.section);
  });

  document.getElementById('mobile-bottom-nav')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-section]');
    if (btn) switchSection(btn.dataset.section);
  });

  document.getElementById('btn-mobile-menu')?.addEventListener('click', openMobileMenu);
  document.getElementById('btn-close-mobile-menu')?.addEventListener('click', closeMobileMenu);
  document.getElementById('mobile-menu-overlay')?.addEventListener('click', closeMobileMenu);

  bindDataButtons(
    document.getElementById('btn-link-json'),
    document.getElementById('btn-export-json'),
    document.getElementById('btn-import-json')
  );
  bindDataButtons(
    document.getElementById('btn-link-json-sheet'),
    document.getElementById('btn-export-json-sheet'),
    document.getElementById('btn-import-json-sheet')
  );

  document.getElementById('input-import-json').addEventListener('change', e => {
    importJsonData(e.target.files[0]);
    e.target.value = '';
  });

  document.getElementById('input-import-excel').addEventListener('change', e => {
    importInventoryExcel(e.target.files[0]);
    e.target.value = '';
  });

  ['btn-export-excel', 'btn-export-excel-main', 'btn-export-excel-sheet'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', () => {
      closeMobileMenu();
      exportInventoryExcel();
    });
  });

  ['btn-import-excel', 'btn-import-excel-main', 'btn-import-excel-sheet'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', triggerExcelImport);
  });

  document.getElementById('books-list').addEventListener('click', e => {
    const editBtn = e.target.closest('[data-edit-book]');
    if (editBtn) {
      openBookEdit(editBtn.dataset.editBook);
      return;
    }
    const deleteBtn = e.target.closest('[data-delete-book]');
    if (deleteBtn) deleteBook(deleteBtn.dataset.deleteBook);
  });

  document.getElementById('btn-cancel-edit-book').addEventListener('click', closeBookEdit);

  document.getElementById('form-edit-book').addEventListener('submit', async e => {
    e.preventDefault();
    const id = document.getElementById('edit-book-id').value;
    const groupId = document.getElementById('edit-book-group').value;
    const title = document.getElementById('edit-book-title').value.trim();
    const stock = parseInt(document.getElementById('edit-book-stock').value, 10);

    const saved = await saveBookEdit(id, groupId, title, stock);
    if (!saved) return;

    closeBookEdit();
    renderAll();
    showToast('تم حفظ تعديلات الكتاب');
  });

  document.getElementById('groups-list')?.addEventListener('click', e => {
    const deleteBookBtn = e.target.closest('[data-delete-book]');
    if (deleteBookBtn) {
      deleteBook(deleteBookBtn.dataset.deleteBook);
      return;
    }
    const deleteGroupBtn = e.target.closest('[data-delete-group]');
    if (deleteGroupBtn) deleteGroup(deleteGroupBtn.dataset.deleteGroup);
  });

  document.getElementById('branches-list').addEventListener('click', e => {
    const viewBtn = e.target.closest('[data-view-branch]');
    if (viewBtn) {
      openBranchDetail(viewBtn.dataset.viewBranch);
      return;
    }
    const deleteBtn = e.target.closest('[data-delete-branch]');
    if (deleteBtn) deleteBranch(deleteBtn.dataset.deleteBranch);
  });

  document.getElementById('btn-back-branches')?.addEventListener('click', closeBranchDetail);

  document.getElementById('form-add-group').addEventListener('submit', async e => {
    e.preventDefault();
    const name = document.getElementById('group-name').value.trim();
    const raw = document.getElementById('group-books-input').value;
    const defaultStock = parseInt(document.getElementById('group-default-stock').value, 10);

    if (!name) { showToast('يرجى إدخال اسم المجموعة', 'error'); return; }
    if (groups.some(g => g.name.toLowerCase() === name.toLowerCase())) {
      showToast('اسم المجموعة موجود مسبقاً', 'error');
      return;
    }
    if (isNaN(defaultStock) || defaultStock < 0) {
      showToast('المخزون الافتراضي غير صالح', 'error');
      return;
    }

    const entries = raw.split('\n').map(line => parseBatchBookLine(line, defaultStock)).filter(Boolean);
    if (entries.length === 0) {
      showToast('أدخل كتاباً واحداً على الأقل', 'error');
      return;
    }

    const group = { id: generateId(), name };
    groups.push(group);
    const { added, skipped } = addBooksToGroup(group.id, entries);

    if (added === 0) {
      groups = groups.filter(g => g.id !== group.id);
      showToast('لم تُضف أي كتب — المجموعة لم تُنشأ', 'error');
      return;
    }

    await saveAllData();
    e.target.reset();
    document.getElementById('group-default-stock').value = '0';
    renderAll();

    if (skipped > 0) {
      showToast(`تم إنشاء ${name} بـ ${added} كتاب — تخطي ${skipped}`);
    } else {
      showToast(`تم إنشاء مجموعة ${name} بـ ${added} كتاب`);
    }
  });

  document.getElementById('form-add-books-to-group').addEventListener('submit', async e => {
    e.preventDefault();
    const groupId = document.getElementById('add-to-group-select').value;
    const raw = document.getElementById('add-to-group-books').value;
    const defaultStock = parseInt(document.getElementById('add-to-group-stock').value, 10);

    if (!groupId) { showToast('اختر المجموعة', 'error'); return; }
    if (isNaN(defaultStock) || defaultStock < 0) {
      showToast('المخزون الافتراضي غير صالح', 'error');
      return;
    }

    const entries = raw.split('\n').map(line => parseBatchBookLine(line, defaultStock)).filter(Boolean);
    if (entries.length === 0) {
      showToast('أدخل كتاباً واحداً على الأقل', 'error');
      return;
    }

    const { added, skipped } = addBooksToGroup(groupId, entries);
    if (added === 0) {
      showToast('لم تُضف كتب — العناوين مكررة أو غير صالحة', 'error');
      return;
    }

    await saveAllData();
    e.target.reset();
    document.getElementById('add-to-group-stock').value = '0';
    renderAll();

    const groupName = getGroupName(groupId);
    if (skipped > 0) {
      showToast(`أُضيف ${added} كتاب لـ ${groupName} — تخطي ${skipped}`);
    } else {
      showToast(`أُضيف ${added} كتاب لـ ${groupName}`);
    }
  });

  document.getElementById('form-add-book').addEventListener('submit', async e => {
    e.preventDefault();
    const groupId = document.getElementById('book-group').value;
    const title = document.getElementById('book-title').value.trim();
    const stock = parseInt(document.getElementById('book-stock').value, 10);

    if (!groupId) { showToast('يرجى اختيار المجموعة', 'error'); return; }
    if (!title) { showToast('يرجى إدخال عنوان الكتاب', 'error'); return; }
    if (isNaN(stock) || stock < 0) { showToast('المخزون يجب أن يكون رقماً موجباً أو صفر', 'error'); return; }

    if (isBookDuplicateInGroup(groupId, title)) {
      showToast('هذا الكتاب موجود في المجموعة مسبقاً', 'error');
      return;
    }

    books.push({ id: generateId(), title, stock, groupId });
    await saveAllData();
    e.target.reset();
    document.getElementById('book-stock').value = '0';
    renderAll();
    showToast('تم إضافة الكتاب بنجاح');
  });

  document.getElementById('kits-list')?.addEventListener('click', e => {
    const editBtn = e.target.closest('[data-edit-kit]');
    if (editBtn) {
      openKitEdit(editBtn.dataset.editKit);
      return;
    }
    const deleteBtn = e.target.closest('[data-delete-kit]');
    if (deleteBtn) deleteKit(deleteBtn.dataset.deleteKit);
  });

  document.getElementById('btn-cancel-edit-kit')?.addEventListener('click', closeKitEdit);

  document.getElementById('form-edit-kit')?.addEventListener('submit', async e => {
    e.preventDefault();
    const id = document.getElementById('edit-kit-id').value;
    const kitType = document.getElementById('edit-kit-type').value;
    const title = document.getElementById('edit-kit-title').value.trim();
    const stock = parseInt(document.getElementById('edit-kit-stock').value, 10);

    const saved = await saveKitEdit(id, kitType, title, stock);
    if (!saved) return;

    closeKitEdit();
    renderAll();
    showToast('تم حفظ تعديلات الكت');
  });

  document.getElementById('form-add-kit')?.addEventListener('submit', async e => {
    e.preventDefault();
    const kitType = document.getElementById('kit-type').value;
    const title = document.getElementById('kit-title').value.trim();
    const stock = parseInt(document.getElementById('kit-stock').value, 10);

    const type = normalizeKitType(kitType);
    if (!KIT_TYPES.includes(type)) { showToast('يرجى اختيار النوع (Arduino أو IOT)', 'error'); return; }
    if (!title) { showToast('يرجى إدخال اسم الكت', 'error'); return; }
    if (isNaN(stock) || stock < 0) { showToast('المخزون يجب أن يكون رقماً موجباً أو صفر', 'error'); return; }

    if (isKitDuplicateInType(type, title)) {
      showToast('هذا الكت موجود في هذا النوع مسبقاً', 'error');
      return;
    }

    kits.push({ id: generateId(), title, stock, kitType: type });
    await saveAllData();
    e.target.reset();
    document.getElementById('kit-stock').value = '0';
    renderAll();
    showToast('تم إضافة الكت بنجاح');
  });

  document.getElementById('form-add-branch').addEventListener('submit', async e => {
    e.preventDefault();
    const name = document.getElementById('branch-name').value.trim();
    if (!name) { showToast('يرجى إدخال اسم الفرع', 'error'); return; }

    const duplicate = branches.some(b => b.name.toLowerCase() === name.toLowerCase());
    if (duplicate) { showToast('هذا الفرع مسجل مسبقاً', 'error'); return; }

    branches.push({ id: generateId(), name });
    await saveAllData();
    e.target.reset();
    renderAll();
    showToast('تم إضافة الفرع بنجاح');
  });

  document.getElementById('form-transaction').addEventListener('submit', async e => {
    e.preventDefault();

    const items = getSelectedTxItems();
    const branchId = document.getElementById('tx-branch').value;
    const type = document.querySelector('input[name="tx-type"]:checked').value;
    const handledBy = document.getElementById('tx-person').value.trim();
    const notes = document.getElementById('tx-notes').value.trim();

    if (items.length === 0) {
      const anyBookChecked = document.querySelector('#tx-groups-books-panel input[data-tx-book]:checked');
      const anyKitChecked = document.querySelector('#tx-kits-panel input[data-tx-kit]:checked');
      if (anyBookChecked || anyKitChecked) {
        showToast('حدد عدداً صحيحاً (أكبر من صفر) لكل عنصر محدد', 'error');
      } else {
        showToast('اختر كتاباً أو كتاً واحداً على الأقل وحدد العدد', 'error');
      }
      return;
    }
    if (!branchId) { showToast('يرجى اختيار الفرع', 'error'); return; }
    if (!handledBy) { showToast('يرجى إدخال اسم الشخص', 'error'); return; }

    const branch = branches.find(b => b.id === branchId);
    if (!branch) { showToast('بيانات غير صالحة', 'error'); return; }

    for (const { itemType, id, quantity } of items) {
      const item = itemType === 'kit' ? getKitById(id) : getBookById(id);
      if (!item) { showToast('بيانات غير صالحة', 'error'); return; }
      if (type === 'OUT' && quantity > item.stock) {
        const label = itemType === 'kit' ? 'كت' : 'كتاب';
        showToast(`لا يمكن التسليم! "${item.title}" (${label}): المخزون ${item.stock} والمطلوب ${quantity}`, 'error');
        return;
      }
    }

    const txDate = new Date().toISOString();
    let totalQty = 0;

    for (const { itemType, id, quantity } of items) {
      const item = itemType === 'kit' ? getKitById(id) : getBookById(id);
      if (type === 'IN') item.stock += quantity;
      else item.stock -= quantity;
      totalQty += quantity;

      if (itemType === 'kit') {
        transactions.push({
          id: generateId(),
          date: txDate,
          itemType: 'kit',
          kitId: item.id,
          kitTitle: item.title,
          kitType: item.kitType,
          bookId: null,
          bookTitle: '',
          groupId: null,
          groupName: '',
          branchId: branch.id,
          branch: branch.name,
          handledBy,
          type,
          quantity,
          notes: notes || '',
        });
      } else {
        const group = getGroupById(item.groupId);
        transactions.push({
          id: generateId(),
          date: txDate,
          itemType: 'book',
          bookId: item.id,
          bookTitle: item.title,
          kitId: null,
          kitTitle: '',
          kitType: '',
          groupId: group?.id || item.groupId,
          groupName: group?.name || getGroupName(item.groupId),
          branchId: branch.id,
          branch: branch.name,
          handledBy,
          type,
          quantity,
          notes: notes || '',
        });
      }
    }

    await saveAllData();

    e.target.reset();
    document.querySelector('input[name="tx-type"][value="IN"]').checked = true;
    renderTransactionGroupsBooks();
    renderTransactionKits();
    renderAll();

    const action = type === 'IN' ? 'استلام' : 'تسليم';
    showToast(`تم تسجيل ${action} — ${items.length} عنصر · إجمالي ${totalQty} نسخة`);
  });

  document.getElementById('tx-groups-books-panel')?.addEventListener('change', onTxPanelChange);
  document.getElementById('tx-groups-books-panel')?.addEventListener('input', onTxPanelChange);
  document.getElementById('tx-kits-panel')?.addEventListener('change', onTxKitsPanelChange);
  document.getElementById('tx-kits-panel')?.addEventListener('input', onTxKitsPanelChange);
  document.getElementById('tx-expand-all')?.addEventListener('click', toggleSelectAllTx);
  document.querySelectorAll('input[name="tx-type"]').forEach(r => {
    r.addEventListener('change', updateStockHint);
  });

  document.getElementById('btn-export-csv').addEventListener('click', () => {
    exportInventoryExcel();
  });

  document.getElementById('history-tbody')?.addEventListener('click', e => {
    const deleteBtn = e.target.closest('[data-delete-tx]');
    if (deleteBtn) {
      deleteTx(deleteBtn.dataset.deleteTx);
      return;
    }
    const editBtn = e.target.closest('[data-edit-tx]');
    if (editBtn) openTxEdit(editBtn.dataset.editTx);
  });

  document.getElementById('history-cards')?.addEventListener('click', e => {
    const deleteBtn = e.target.closest('[data-delete-tx]');
    if (deleteBtn) {
      deleteTx(deleteBtn.dataset.deleteTx);
      return;
    }
    const editBtn = e.target.closest('[data-edit-tx]');
    if (editBtn) openTxEdit(editBtn.dataset.editTx);
  });

  document.getElementById('btn-delete-edit-tx')?.addEventListener('click', () => {
    const id = document.getElementById('edit-tx-id')?.value;
    if (id) deleteTx(id);
  });

  document.getElementById('btn-cancel-edit-tx')?.addEventListener('click', closeTxEdit);

  document.getElementById('form-edit-tx')?.addEventListener('submit', async e => {
    e.preventDefault();
    const id = document.getElementById('edit-tx-id').value;
    const itemValue = document.getElementById('edit-tx-book').value;
    const branchId = document.getElementById('edit-tx-branch').value;
    const type = document.querySelector('input[name="edit-tx-type"]:checked')?.value;
    const quantity = parseInt(document.getElementById('edit-tx-quantity').value, 10);
    const handledBy = document.getElementById('edit-tx-person').value.trim();
    const notes = document.getElementById('edit-tx-notes').value.trim();

    const saved = await saveTxEdit(id, itemValue, branchId, type, quantity, handledBy, notes);
    if (!saved) return;

    closeTxEdit();
    renderAll();
    showToast('تم حفظ تعديلات العملية');
  });

  ['edit-tx-book', 'edit-tx-quantity'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', updateEditTxStockHint);
    document.getElementById(id)?.addEventListener('input', updateEditTxStockHint);
  });
  document.querySelectorAll('input[name="edit-tx-type"]').forEach(r => {
    r.addEventListener('change', updateEditTxStockHint);
  });

  document.getElementById('inventory-list')?.addEventListener('input', onInventoryInput);
  document.getElementById('inventory-list')?.addEventListener('change', onInventoryInput);
  document.getElementById('btn-apply-inventory')?.addEventListener('click', applyInventoryCounts);
  document.getElementById('btn-clear-inventory')?.addEventListener('click', clearInventoryCounts);
  document.getElementById('inventory-filter-mismatch')?.addEventListener('change', e => {
    captureInventoryCounts();
    inventoryShowMismatchOnly = e.target.checked;
    renderInventory();
  });

  document.getElementById('filter-group')?.addEventListener('change', e => {
    pageFilters.groupId = e.target.value;
    if (pageFilters.itemKey.startsWith('book:')) {
      const book = getBookById(pageFilters.itemKey.slice(5));
      if (pageFilters.groupId && book?.groupId !== pageFilters.groupId) {
        pageFilters.itemKey = '';
      }
    }
    renderPageFilterBar();
    renderAll();
  });

  document.getElementById('filter-item')?.addEventListener('change', e => {
    pageFilters.itemKey = e.target.value;
    updatePageFilterUI();
    renderAll();
  });

  document.getElementById('filter-branch')?.addEventListener('change', e => {
    pageFilters.branchId = e.target.value;
    updatePageFilterUI();
    renderAll();
  });

  document.getElementById('page-filter-clear')?.addEventListener('click', clearPageFilters);
}

// ─── Init ───
document.addEventListener('DOMContentLoaded', async () => {
  await restoreLinkedFileHandle();
  await loadData();
  initEventListeners();
  initAutoSync();
  renderAll();
  syncPullFromRemote();
});
