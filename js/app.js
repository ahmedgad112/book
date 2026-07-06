// ─── Storage Keys ───
const STORAGE_KEYS = {
  books: 'bookstor_books',
  branches: 'bookstor_branches',
  groups: 'bookstor_groups',
  transactions: 'bookstor_transactions',
  snapshot: 'bookstor_snapshot',
  fileHandle: 'bookstor_has_file_handle',
};

const DATA_FILE_NAME = 'data.json';
const DATA_VERSION = 1;

// ─── State ───
let books = [];
let branches = [];
let groups = [];
let transactions = [];
let jsonFileHandle = null;
let editingBookId = null;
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
  branches = data.branches || [];
  transactions = data.transactions || [];
}

function saveToLocalStorage() {
  const payload = buildDataPayload();
  localStorage.setItem(STORAGE_KEYS.snapshot, JSON.stringify(payload));
  localStorage.setItem(STORAGE_KEYS.groups, JSON.stringify(groups));
  localStorage.setItem(STORAGE_KEYS.books, JSON.stringify(books));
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
  branches: 'إدارة الفروع',
  transaction: 'عملية جديدة',
  history: 'سجل العمليات',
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

function exportInventoryExcel() {
  if (typeof XLSX === 'undefined') {
    showToast('مكتبة الإكسيل غير محمّلة — تحقق من الاتصال', 'error');
    return;
  }

  const booksSheet = [
    ['المجموعة', 'عنوان الكتاب', 'المخزون'],
    ...books.map(b => [getGroupName(b.groupId), b.title, b.stock]),
  ];

  const branchesSheet = [
    ['اسم الفرع'],
    ...branches.map(b => [b.name]),
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(booksSheet), 'الكتب');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(branchesSheet), 'الفروع');

  const date = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(workbook, `المخزون_${date}.xlsx`);
  showToast('تم تصدير ملف الإكسيل — عدّله وارفعه تاني');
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

    const branchesSheetName = workbook.SheetNames.find(name => name === 'الفروع' || normalizeHeaderCell(name).includes('فروع'));
    if (branchesSheetName) {
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[branchesSheetName], { header: 1, defval: '', raw: false });
      importBranchesFromRows(rows, stats);
    }

    const totalChanges = stats.booksAdded + stats.booksUpdated + stats.branchesAdded + stats.groupsCreated;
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

function triggerExcelImport() {
  closeMobileMenu();
  document.getElementById('input-import-excel').click();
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
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === name);
  });
  document.querySelectorAll('.mobile-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === name);
  });
  const pageTitle = document.getElementById('mobile-page-title');
  if (pageTitle && SECTION_TITLES[name]) pageTitle.textContent = SECTION_TITLES[name];

  if (window.innerWidth < 768) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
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

function getGroupById(id) {
  return groups.find(g => g.id === id);
}

function getGroupName(groupId) {
  if (!groupId) return 'بدون مجموعة';
  return getGroupById(groupId)?.name || 'بدون مجموعة';
}

function getBooksByGroup(groupId) {
  return books.filter(b => b.groupId === groupId);
}

function isBookDuplicateInGroup(groupId, title, excludeId = null) {
  const key = title.toLowerCase();
  return books.some(b => b.groupId === groupId && b.title.toLowerCase() === key && b.id !== excludeId);
}

function getTotalStock() {
  return books.reduce((sum, b) => sum + b.stock, 0);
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
  document.getElementById('stat-books-count').textContent = books.length;

  const booksList = document.getElementById('dashboard-books-list');
  if (books.length === 0) {
    booksList.innerHTML = '<p class="text-slate-500">لا توجد كتب مسجلة</p>';
  } else {
    const grouped = groups.map(g => {
      const gBooks = getBooksByGroup(g.id);
      if (gBooks.length === 0) return '';
      return `
        <div class="mb-3">
          <p class="text-xs text-indigo-600 font-medium mb-1.5">📦 ${escapeHtml(g.name)}</p>
          ${gBooks.map(b => `
            <div class="flex justify-between items-center glass rounded-lg px-3 py-2 mb-1">
              <span class="truncate ml-2">${escapeHtml(b.title)}</span>
              <span class="font-semibold text-indigo-600 shrink-0">${b.stock}</span>
            </div>
          `).join('')}
        </div>
      `;
    }).join('');
    const ungrouped = books.filter(b => !b.groupId || !getGroupById(b.groupId));
    const otherHtml = ungrouped.length ? `
      <div class="mb-3">
        <p class="text-xs text-slate-400 font-medium mb-1.5">أخرى</p>
        ${ungrouped.map(b => `
          <div class="flex justify-between items-center glass rounded-lg px-3 py-2 mb-1">
            <span class="truncate ml-2">${escapeHtml(b.title)}</span>
            <span class="font-semibold text-indigo-600 shrink-0">${b.stock}</span>
          </div>
        `).join('')}
      </div>
    ` : '';
    booksList.innerHTML = grouped + otherHtml || '<p class="text-slate-500">لا توجد كتب مسجلة</p>';
  }

  const recent = document.getElementById('dashboard-recent');
  const last5 = [...transactions].reverse().slice(0, 5);
  if (last5.length === 0) {
    recent.innerHTML = '<p class="text-slate-500">لا توجد عمليات بعد</p>';
  } else {
    recent.innerHTML = last5.map(tx => {
      const badge = tx.type === 'IN'
        ? '<span class="text-emerald-600 text-xs">استلام</span>'
        : '<span class="text-rose-600 text-xs">تسليم</span>';
      return `
        <div class="flex justify-between items-center glass rounded-lg px-3 py-2 text-xs">
          <span class="truncate ml-2">${escapeHtml(tx.bookTitle)} — ${escapeHtml(tx.branch)}</span>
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

function renderGroups() {
  renderGroupSelects();
  const container = document.getElementById('groups-list');
  if (!container) return;

  if (groups.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm">لا توجد مجموعات. أنشئ مجموعة Spark مثلاً وأضف الكتب جواها.</p>';
    return;
  }

  container.innerHTML = groups.map(g => {
    const gBooks = getBooksByGroup(g.id);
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
  }).join('');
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
    const gBooks = getBooksByGroup(g.id);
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

  const ungrouped = books.filter(b => !b.groupId || !getGroupById(b.groupId));
  const otherSection = ungrouped.length ? `
    <div class="mb-4">
      <p class="text-sm font-semibold text-slate-400 mb-2">أخرى</p>
      <div class="space-y-2 mr-2">
        ${ungrouped.map(bookRow).join('')}
      </div>
    </div>
  ` : '';

  container.innerHTML = sections + otherSection;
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

// ─── Render: Branches ───
function renderBranches() {
  const container = document.getElementById('branches-list');
  if (branches.length === 0) {
    container.innerHTML = '<p class="text-slate-500 text-sm">لا توجد فروع. أضف فرعاً جديداً أعلاه.</p>';
    return;
  }
  container.innerHTML = branches.map(b => `
    <span class="inline-flex items-center gap-2 glass rounded-full px-4 py-2 text-sm">
      🏢 ${escapeHtml(b.name)}
      <button data-delete-branch="${b.id}" class="btn-delete-branch text-rose-600 hover:text-rose-700 text-xs ml-1" title="حذف">✕</button>
    </span>
  `).join('');
}

async function deleteBranch(id) {
  if (!confirm('هل أنت متأكد من حذف هذا الفرع؟')) return;
  branches = branches.filter(b => b.id !== id);
  await saveAllData();
  renderAll();
  showToast('تم حذف الفرع');
}

// ─── Render: Transaction Form ───
function captureTxFormState() {
  const state = { groups: {}, books: {} };
  document.querySelectorAll('#tx-groups-books-panel input[data-tx-group]').forEach(cb => {
    state.groups[cb.dataset.txGroup] = cb.checked;
  });
  document.querySelectorAll('#tx-groups-books-panel input[data-tx-book]').forEach(cb => {
    const id = cb.dataset.txBook;
    const qtyEl = document.querySelector(`input[data-tx-qty="${id}"]`);
    state.books[id] = { checked: cb.checked, qty: qtyEl?.value || '1' };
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
      items.push({ bookId, quantity });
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
    const gBooks = getBooksByGroup(g.id);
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
  }).join('');

  updateStockHint();
}

function renderTransactionDropdowns() {
  const branchSelect = document.getElementById('tx-branch');
  const prevBranch = branchSelect?.value;
  const prevState = captureTxFormState();

  renderTransactionGroupsBooks(prevState);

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

  if (e.target.matches('input[data-tx-qty]')) {
    updateStockHint();
  }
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
  const panel = document.getElementById('tx-groups-books-panel');
  const btn = document.getElementById('tx-expand-all');
  if (!panel) return;

  const allGroupCbs = panel.querySelectorAll('input[data-tx-group]');
  const allBookCbs = panel.querySelectorAll('input[data-tx-book]');
  const allSelected = [...allBookCbs].every(cb => cb.checked);

  allGroupCbs.forEach(cb => { cb.checked = !allSelected; cb.indeterminate = false; });
  allBookCbs.forEach(cb => {
    cb.checked = !allSelected;
    const qtyInput = document.querySelector(`input[data-tx-qty="${cb.dataset.txBook}"]`);
    if (qtyInput) {
      qtyInput.disabled = allSelected;
      if (!allSelected) qtyInput.value = qtyInput.value || '1';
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

  items.forEach(({ bookId, quantity }) => {
    const book = getBookById(bookId);
    if (!book) return;
    selectedGroups.add(book.groupId);
    totalQty += quantity;
    if (type === 'OUT' && quantity > book.stock) insufficient.push(book.title);
  });

  countEl?.classList.remove('hidden');
  countEl.textContent = `${items.length} كتاب من ${selectedGroups.size} مجموعة — إجمالي العدد: ${totalQty}`;

  hint?.classList.remove('hidden');
  if (type === 'OUT' && insufficient.length > 0) {
    hint.textContent = `مخزون غير كافٍ: ${insufficient.slice(0, 3).join('، ')}${insufficient.length > 3 ? '...' : ''}`;
    hint.className = 'text-xs text-rose-600 mt-1 font-medium';
  } else if (type === 'OUT') {
    hint.textContent = 'سيُخصم العدد المحدد من مخزون كل كتاب';
    hint.className = 'text-xs text-amber-600 mt-1';
  } else {
    hint.textContent = 'سيُضاف العدد المحدد لمخزون كل كتاب';
    hint.className = 'text-xs text-slate-400 mt-1';
  }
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
  const sorted = [...transactions].reverse();

  if (tbody) {
    tbody.innerHTML = sorted.map((tx, i) => {
      const isIn = tx.type === 'IN';
      const badge = getTxBadge(isIn);
      return `
        <tr class="border-b border-slate-100 hover:bg-slate-50 transition">
          <td class="px-3 py-3 text-slate-400">${sorted.length - i}</td>
          <td class="px-3 py-3 whitespace-nowrap">${formatDate(tx.date)}</td>
          <td class="px-3 py-3 text-indigo-600">${escapeHtml(tx.groupName || getGroupName(tx.groupId))}</td>
          <td class="px-3 py-3">${escapeHtml(tx.bookTitle)}</td>
          <td class="px-3 py-3">${escapeHtml(tx.branch)}</td>
          <td class="px-3 py-3">${escapeHtml(tx.handledBy)}</td>
          <td class="px-3 py-3">${badge}</td>
          <td class="px-3 py-3 font-semibold">${tx.quantity}</td>
          <td class="px-3 py-3 text-slate-400 max-w-[150px] truncate" title="${escapeHtml(tx.notes || '')}">${escapeHtml(tx.notes || '—')}</td>
        </tr>
      `;
    }).join('');
  }

  if (cards) {
    cards.innerHTML = sorted.map((tx, i) => {
      const isIn = tx.type === 'IN';
      return `
        <div class="history-card glass rounded-2xl p-4 transition">
          <div class="flex justify-between items-start gap-2 mb-3">
            <div>
              <p class="text-xs text-slate-400">#${sorted.length - i} · ${formatDate(tx.date)}</p>
              <p class="font-semibold text-sm mt-1">${escapeHtml(tx.bookTitle)}</p>
              <p class="text-xs text-indigo-600 mt-0.5">📦 ${escapeHtml(tx.groupName || getGroupName(tx.groupId))}</p>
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
        </div>
      `;
    }).join('');
  }
}

function renderAll() {
  renderDashboard();
  renderGroups();
  renderBooks();
  renderBranches();
  renderTransactionDropdowns();
  renderHistory();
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
    closeMobileMenu();
    document.getElementById('input-import-json').click();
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
    const btn = e.target.closest('[data-delete-branch]');
    if (btn) deleteBranch(btn.dataset.deleteBranch);
  });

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
      const anyChecked = document.querySelector('#tx-groups-books-panel input[data-tx-book]:checked');
      if (anyChecked) {
        showToast('حدد عدداً صحيحاً (أكبر من صفر) لكل كتاب محدد', 'error');
      } else {
        showToast('اختر كتاباً واحداً على الأقل وحدد العدد', 'error');
      }
      return;
    }
    if (!branchId) { showToast('يرجى اختيار الفرع', 'error'); return; }
    if (!handledBy) { showToast('يرجى إدخال اسم الشخص', 'error'); return; }

    const branch = branches.find(b => b.id === branchId);
    if (!branch) { showToast('بيانات غير صالحة', 'error'); return; }

    for (const { bookId, quantity } of items) {
      const book = getBookById(bookId);
      if (!book) { showToast('بيانات غير صالحة', 'error'); return; }
      if (type === 'OUT' && quantity > book.stock) {
        showToast(`لا يمكن التسليم! "${book.title}": المخزون ${book.stock} والمطلوب ${quantity}`, 'error');
        return;
      }
    }

    const txDate = new Date().toISOString();
    let totalQty = 0;

    for (const { bookId, quantity } of items) {
      const book = getBookById(bookId);
      const group = getGroupById(book.groupId);
      if (type === 'IN') book.stock += quantity;
      else book.stock -= quantity;
      totalQty += quantity;

      transactions.push({
        id: generateId(),
        date: txDate,
        groupId: group?.id || book.groupId,
        groupName: group?.name || getGroupName(book.groupId),
        bookId: book.id,
        bookTitle: book.title,
        branchId: branch.id,
        branch: branch.name,
        handledBy,
        type,
        quantity,
        notes: notes || '',
      });
    }

    await saveAllData();

    e.target.reset();
    document.querySelector('input[name="tx-type"][value="IN"]').checked = true;
    renderTransactionGroupsBooks();
    renderAll();

    const action = type === 'IN' ? 'استلام' : 'تسليم';
    showToast(`تم تسجيل ${action} — ${items.length} كتاب · إجمالي ${totalQty} نسخة`);
  });

  document.getElementById('tx-groups-books-panel')?.addEventListener('change', onTxPanelChange);
  document.getElementById('tx-groups-books-panel')?.addEventListener('input', onTxPanelChange);
  document.getElementById('tx-expand-all')?.addEventListener('click', toggleSelectAllTx);
  document.querySelectorAll('input[name="tx-type"]').forEach(r => {
    r.addEventListener('change', updateStockHint);
  });

  document.getElementById('btn-export-csv').addEventListener('click', () => {
    if (transactions.length === 0) {
      showToast('لا توجد عمليات للتصدير', 'error');
      return;
    }

    const headers = ['ID', 'التاريخ والوقت', 'المجموعة', 'عنوان الكتاب', 'الفرع', 'المستلم / المسلّم', 'النوع', 'العدد', 'ملاحظات'];
    const rows = transactions.map(tx => [
      tx.id,
      formatDate(tx.date),
      tx.groupName || getGroupName(tx.groupId),
      tx.bookTitle,
      tx.branch,
      tx.handledBy,
      tx.type === 'IN' ? 'استلام (IN)' : 'تسليم (OUT)',
      tx.quantity,
      tx.notes || '',
    ]);

    const csvContent = [headers, ...rows]
      .map(row => row.map(cell => {
        const str = String(cell);
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
          return '"' + str.replace(/"/g, '""') + '"';
        }
        return str;
      }).join(','))
      .join('\r\n');

    const BOM = '\uFEFF';
    const blob = new Blob([BOM + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const now = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `سجل_العمليات_${now}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    showToast('تم تصدير الملف بنجاح — افتحه في Excel');
  });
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
