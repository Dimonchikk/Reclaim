// Reclaim — головний процес.
// Застосунок нічого не обходить: він відкриває офіційні сторінки Apple,
// читає базову інформацію про iPhone вбудованими утилітами libimobiledevice
// і просить пристрій показати системне вікно «Довіряти цьому комп'ютеру».
const { app, BrowserWindow, ipcMain, shell, dialog, nativeImage, net: electronNet } = require('electron');
const { execFile, spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');

// Зовнішні адреси: лише офіційні сервіси Apple та Microsoft Store.
const ALLOWED_HOSTS = [
  'iforgot.apple.com',
  'appleid.apple.com',
  'support.apple.com',
  'getsupport.apple.com',
  'www.icloud.com',
  'www.apple.com',
  'account.apple.com',
  'al-support.apple.com',
  'digital-legacy.apple.com',
  'checkcoverage.apple.com',
  'apps.microsoft.com',
];
const APPLE_DEVICES_STORE_ID = '9NP83LWLPZ9K'; // «Apple Devices» від Apple у Microsoft Store
const APPLE_SERVICE = 'Apple Mobile Device Service';
const REPO = 'Dimonchikk/Reclaim'; // репозиторій, у якому виходять нові версії

// Вбудовані утиліти: поруч із кодом (розробка) або в resources/bin (зібраний застосунок).
const BIN_DIR = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, 'bin');

// ---------- Мова для діалогів і PDF (той самий словник, що й в інтерфейсі) ----------
let LANG = 'uk';
let MAIN_DICT = {};
const LOCALES = { uk: 'uk-UA', ru: 'ru-RU', en: 'en-US' };
function loadLang(l) {
  LANG = LOCALES[l] ? l : 'uk';
  MAIN_DICT = {};
  if (LANG === 'uk') return;
  try {
    const sandbox = { window: {} };
    require('vm').runInNewContext(fs.readFileSync(path.join(__dirname, 'src', 'lang', LANG + '.js'), 'utf8'), sandbox);
    MAIN_DICT = (sandbox.window.RECLAIM_LANG[LANG] || {}).dict || {};
  } catch (_) {}
}
const T = (s) => (LANG === 'uk' ? s : MAIN_DICT[s] || s);
ipcMain.on('set-lang', (_e, l) => loadLang(l));

function openSafe(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && ALLOWED_HOSTS.includes(u.hostname)) {
      shell.openExternal(u.toString());
      return true;
    }
  } catch (_) {}
  return false;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 940,
    minHeight: 640,
    backgroundColor: '#F5F5F7',
    title: 'Reclaim',
    icon: path.join(__dirname, 'src', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    openSafe(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) e.preventDefault();
  });
}

// ---------- Тема «Скло»: шпалери робочого стола ----------
// Беремо поточні шпалери Windows, зменшуємо до маленької копії (її однаково розмиває CSS)
// і повертаємо як data-URL разом із середньою яскравістю. Нікуди нічого не надсилається.
function wallpaperPath() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    execFile('reg', ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'WallPaper'], { windowsHide: true, timeout: 4000, encoding: 'utf8' }, (err, out) => {
      const m = /WallPaper\s+REG_\w+\s+(.+)/i.exec(String(out || ''));
      const reg = m ? m[1].trim() : '';
      const cached = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');
      resolve([reg, cached].find((f) => f && fs.existsSync(f)) || null);
    });
  });
}
let wallCache = { key: '', data: null };
async function wallpaper() {
  try {
    const file = await wallpaperPath();
    if (!file) return null;
    const st = fs.statSync(file);
    const key = file + ':' + st.mtimeMs + ':' + st.size;
    if (wallCache.key === key) return wallCache.data;
    let img = nativeImage.createFromBuffer(fs.readFileSync(file));
    if (img.isEmpty()) return null;
    const sz = img.getSize();
    img = img.resize({ width: 320, height: Math.max(1, Math.round(320 * sz.height / sz.width)), quality: 'good' });
    // Середня яскравість: на світлих шпалерах затемнення буде сильнішим.
    const tiny = img.resize({ width: 24, height: 16 }).toBitmap(); // BGRA
    let sum = 0;
    for (let i = 0; i < tiny.length; i += 4) sum += 0.0722 * tiny[i] + 0.7152 * tiny[i + 1] + 0.2126 * tiny[i + 2];
    const light = sum / (tiny.length / 4) / 255;
    wallCache = { key, data: { url: 'data:image/jpeg;base64,' + img.toJPEG(80).toString('base64'), light } };
    return wallCache.data;
  } catch (_) {
    return null;
  }
}
ipcMain.handle('wallpaper', () => wallpaper());

// ---------- Вбудовані утиліти ----------
function toolPath(name) {
  return path.join(BIN_DIR, name + '.exe');
}
function toolsPresent() {
  return ['ideviceinfo', 'idevice_id', 'idevicepair'].every((n) => fs.existsSync(toolPath(n)));
}
function runTool(name, args = [], timeout = 8000) {
  return new Promise((resolve) => {
    const exe = toolPath(name);
    if (!fs.existsSync(exe)) return resolve({ ok: false, out: '', err: 'tool-missing' });
    execFile(exe, args, { cwd: BIN_DIR, timeout, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: String(stdout || ''), err: String(stderr || '') });
    });
  });
}

// ---------- Драйвер Apple (Apple Mobile Device Service) ----------
function serviceState() {
  return new Promise((resolve) => {
    execFile('sc', ['query', APPLE_SERVICE], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const out = String(stdout || '');
      if (!/STATE/.test(out)) return resolve({ installed: false, running: false });
      resolve({ installed: true, running: /RUNNING/.test(out) });
    });
  });
}
// Служба Apple слухає локальний порт 27015 (usbmuxd): перевірка на випадок іншого імені служби.
function muxPortOpen() {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: 27015 });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(900, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}
async function driverState() {
  const svc = await serviceState();
  if (svc.installed) return svc;
  if (await muxPortOpen()) return { installed: true, running: true };
  return { installed: false, running: false };
}

ipcMain.handle('driver-status', () => driverState());

ipcMain.handle('device-status', async () => {
  const tools = toolsPresent();
  const driver = await driverState();
  if (!tools) return { state: 'no-tools', driver, tools };
  if (!driver.installed) return { state: 'no-driver', driver, tools };
  if (!driver.running) return { state: 'driver-stopped', driver, tools };

  const list = await runTool('idevice_id', ['-l']);
  const udids = list.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!udids.length) return { state: 'no-device', driver, tools };

  const r = await runTool('ideviceinfo', ['-u', udids[0]]);
  if (r.ok && r.out.trim()) {
    const map = {};
    r.out.split(/\r?\n/).forEach((line) => {
      const i = line.indexOf(':');
      if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    });
    const info = {
      udid: udids[0],
      name: map.DeviceName || '',
      model: map.ProductType || '',
      ios: map.ProductVersion || '',
      serial: map.SerialNumber || '',
      imei: map.InternationalMobileEquipmentIdentity || '',
      activation: map.ActivationState || '',
    };
    recordDevice(info);
    return { state: 'ready', driver, tools, count: udids.length, info };
  }
  const text = (r.err + ' ' + r.out).trim();
  const detail = text.slice(0, 300);
  if (/passcode|unlock|locked/i.test(text)) return { state: 'locked', driver, tools, detail };
  if (/trust|pair|lockdownd/i.test(text)) return { state: 'not-trusted', driver, tools, detail };
  return { state: 'error', driver, tools, detail };
});

// Просить iPhone показати вікно «Довіряти цьому комп'ютеру?» — підтверджує лише власник на телефоні.
// ---------- Діагностика iPhone ----------
// Лише читання: загальна інформація, батарея, пам'ять, SIM, стан захисту. На телефоні нічого не змінюється.
function parseKV(out) {
  const map = {};
  String(out || '').split(/\r?\n/).forEach((line) => {
    const i = line.indexOf(':');
    if (i > 0 && !/^\s/.test(line)) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  });
  return map;
}
// Значення з plist (XML), який друкує idevicediagnostics: перше входження ключа.
function plistNum(xml, key) {
  const m = new RegExp(`<key>${key}</key>\\s*<(?:integer|real)>(-?[\\d.]+)</`).exec(xml);
  return m ? Number(m[1]) : null;
}
function plistBool(xml, key) {
  const m = new RegExp(`<key>${key}</key>\\s*<(true|false)\\s*/>`).exec(xml);
  return m ? m[1] === 'true' : null;
}
const bool = (v) => (v === 'true' ? true : v === 'false' ? false : null);
const num = (v) => (v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));

async function deviceDiag(udid) {
  if (!/^[0-9A-Fa-f-]{20,64}$/.test(String(udid || ''))) return { ok: false, error: 'bad-udid' };
  const u = ['-u', udid];
  const g = await runTool('ideviceinfo', u);
  if (!g.ok) return { ok: false, error: (g.err || g.out).slice(0, 200) };
  const m = parseKV(g.out);
  const bat = parseKV((await runTool('ideviceinfo', [...u, '-q', 'com.apple.mobile.battery'])).out);
  const disk = parseKV((await runTool('ideviceinfo', [...u, '-q', 'com.apple.disk_usage'])).out);
  const fmip = parseKV((await runTool('ideviceinfo', [...u, '-q', 'com.apple.fmip'])).out);
  const io = await runTool('idevicediagnostics', [...u, 'ioregentry', 'AppleSmartBattery'], 10000);
  const x = io.ok ? io.out : '';

  // Здоров'я батареї: готовий відсоток (новіші iPhone) або поточна повна ємність / заводська.
  const design = plistNum(x, 'DesignCapacity');
  const full = plistNum(x, 'NominalChargeCapacity') || plistNum(x, 'AppleRawMaxCapacity');
  let health = plistNum(x, 'MaximumCapacityPercent');
  if (health == null && design && full) health = Math.min(100, Math.round((full / design) * 100));
  const temp = plistNum(x, 'Temperature');

  return {
    ok: true,
    device: {
      name: m.DeviceName || '', model: m.ProductType || '', modelNumber: (m.ModelNumber || '') + (m.RegionInfo || ''),
      ios: m.ProductVersion || '', build: m.BuildVersion || '', serial: m.SerialNumber || '',
      imei: m.InternationalMobileEquipmentIdentity || '', imei2: m.InternationalMobileEquipmentIdentity2 || '',
      wifi: m.WiFiAddress || '', bluetooth: m.BluetoothAddress || '', color: m.DeviceEnclosureColor || m.DeviceColor || '',
    },
    security: {
      activation: m.ActivationState || '',
      passcode: bool(m.PasswordProtected),
      findMy: bool(fmip.IsAssociated),
    },
    sim: {
      status: m.SIMStatus || '', tray: m.SIMTrayStatus || '', phone: m.PhoneNumber || '',
      iccid: m.IntegratedCircuitCardIdentity || '', baseband: m.BasebandVersion || '',
    },
    battery: {
      level: num(bat.BatteryCurrentCapacity), charging: bool(bat.BatteryIsCharging),
      health, cycles: plistNum(x, 'CycleCount'), design, full,
      temp: temp == null ? null : Math.round(temp / 10) / 10,
      readable: !!x,
    },
    disk: {
      total: num(disk.TotalDiskCapacity), data: num(disk.TotalDataCapacity),
      free: num(disk.AmountDataAvailable) ?? num(disk.TotalDataAvailable),
    },
  };
}
ipcMain.handle('device-diag', (_e, udid) => deviceDiag(udid));

ipcMain.handle('device-pair', async () => {
  const r = await runTool('idevicepair', ['pair'], 20000);
  const text = (r.out + ' ' + r.err).trim();
  return { ok: /SUCCESS/i.test(text), text: text.slice(0, 300) };
});

// ---------- Відкриття офіційних джерел ----------
ipcMain.handle('open-external', (_e, url) => openSafe(url));
ipcMain.handle('open-apple-devices', async () => {
  try {
    await shell.openExternal('ms-windows-store://pdp/?productid=' + APPLE_DEVICES_STORE_ID);
  } catch (_) {
    shell.openExternal('https://apps.microsoft.com/detail/' + APPLE_DEVICES_STORE_ID.toLowerCase());
  }
  return true;
});

// ---------- Історія підключених iPhone (лише локально, у папці даних застосунку) ----------
const HISTORY_LIMIT = 50;
const histFile = () => path.join(app.getPath('userData'), 'iphones.json');
function readHistory() {
  try {
    const a = JSON.parse(fs.readFileSync(histFile(), 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch (_) { return []; }
}
function writeHistory(list) {
  try {
    fs.mkdirSync(path.dirname(histFile()), { recursive: true });
    fs.writeFileSync(histFile(), JSON.stringify(list.slice(0, HISTORY_LIMIT), null, 2));
  } catch (_) {}
}
// Запис без дублікатів: той самий серійний номер (або IMEI) лише оновлює дату й версію iOS.
function recordDevice(i) {
  const key = i.serial || i.imei;
  if (!key) return;
  const list = readHistory();
  const today = new Date().toISOString();
  const ex = list.find((x) => (x.serial || x.imei) === key);
  if (!ex) {
    list.unshift({ name: i.name, model: i.model, ios: i.ios, serial: i.serial, imei: i.imei, firstSeen: today, lastSeen: today });
    return writeHistory(list);
  }
  const changed = ex.lastSeen.slice(0, 10) !== today.slice(0, 10) || ex.ios !== i.ios || ex.name !== i.name || (!ex.imei && i.imei);
  if (!changed) return;
  Object.assign(ex, { name: i.name || ex.name, model: i.model || ex.model, ios: i.ios || ex.ios, imei: i.imei || ex.imei, lastSeen: today });
  writeHistory(list);
}
ipcMain.handle('history-list', () => readHistory());
ipcMain.handle('history-clear', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [T('Очистити'), T('Скасувати')],
    defaultId: 1,
    cancelId: 1,
    title: T('Історія iPhone'),
    message: T('Очистити історію підключених iPhone?'),
    detail: T('Видалиться список на цьому комп’ютері. На самих телефонах нічого не зміниться.'),
  });
  if (response !== 0) return { ok: false };
  writeHistory([]);
  return { ok: true };
});

// ---------- Перевірка оновлень ----------
// Запитує в GitHub лише номер останнього опублікованого релізу. Нічого не завантажує й не встановлює.
function cmpVer(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
ipcMain.handle('check-update', async () => {
  const current = app.getVersion();
  try {
    const res = await electronNet.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Reclaim' },
    });
    if (res.status === 404) return { ok: true, current, latest: null, newer: false }; // релізів ще немає
    if (!res.ok) return { ok: false, current, error: 'HTTP ' + res.status };
    const j = await res.json();
    const latest = String(j.tag_name || '').replace(/^v/i, '');
    if (!/^\d+(\.\d+)*$/.test(latest)) return { ok: false, current, error: 'bad-tag' };
    return { ok: true, current, latest, newer: cmpVer(latest, current) > 0 };
  } catch (_) {
    return { ok: false, current, error: 'offline' };
  }
});
// Сторінку релізу відкриває сам застосунок за власною адресою, а не за адресою від сторінки.
ipcMain.handle('open-release', () => {
  shell.openExternal(`https://github.com/${REPO}/releases/latest`);
  return true;
});

// ---------- Журнал змін (CHANGES.md: кожна версія — розділ «## номер») ----------
ipcMain.handle('changelog', () => {
  try {
    const text = fs.readFileSync(path.join(__dirname, 'CHANGES.md'), 'utf8');
    const out = [];
    let cur = null;
    text.split(/\r?\n/).forEach((line) => {
      const h = line.match(/^##\s+(\d+(?:\.\d+)*)\s*$/);
      if (h) { cur = { version: h[1], items: [] }; out.push(cur); return; }
      const li = line.match(/^[-*]\s+(.*)$/);
      if (cur && li) cur.items.push(li[1]);
    });
    return out;
  } catch (_) { return []; }
});

// ---------- Версія та видалення ----------
ipcMain.handle('app-info', () => ({
  version: app.getVersion(),
  packaged: app.isPackaged,
  tools: toolsPresent(),
}));

ipcMain.handle('uninstall', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const uninstaller = path.join(path.dirname(process.execPath), 'Uninstall Reclaim.exe');
  if (app.isPackaged && fs.existsSync(uninstaller)) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: [T('Видалити'), T('Скасувати')],
      defaultId: 1,
      cancelId: 1,
      title: T('Видалення Reclaim'),
      message: T('Видалити Reclaim з цього комп’ютера?'),
      detail: T('Запуститься стандартна програма видалення Windows.'),
    });
    if (response !== 0) return { ok: false, mode: 'cancelled' };
    spawn(uninstaller, [], { detached: true, stdio: 'ignore' }).unref();
    app.quit();
    return { ok: true, mode: 'uninstaller' };
  }
  if (app.isPackaged) {
    shell.openExternal('ms-settings:appsfeatures'); // «Встановлені програми» у Windows
    return { ok: true, mode: 'settings' };
  }
  return { ok: false, mode: 'folder' }; // запуск із папки: нічого видаляти через Windows
});

// ---------- Пакет доказів власності → PDF ----------
const escHtml = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- PDF-звіт діагностики (для покупця або сервісу) ----------
// Рядки й поради приходять уже перекладені з інтерфейсу; тут лише верстка й збереження.
ipcMain.handle('save-diag-pdf', async (_e, data) => {
  const d = data || {};
  const rows = Array.isArray(d.rows) ? d.rows.slice(0, 40) : [];
  const advice = Array.isArray(d.advice) ? d.advice.slice(0, 12) : [];
  const dot = { ok: '#34C759', bad: '#FF3B30', warn: '#FF9500', info: '#0A84FF' };
  const html = `<!doctype html><meta charset="utf-8"><body style="font-family:Segoe UI,Arial,sans-serif;padding:36px 40px;color:#1D1D1F">
    <h1 style="font-weight:600;margin:0 0 4px">${escHtml(d.title || '')}</h1>
    <p style="color:#6E6E73;margin:0 0 22px">${escHtml(d.made || '')} · ${new Date().toLocaleString(LOCALES[LANG])}</p>
    <table style="border-collapse:collapse;width:100%;font-size:14px">${rows.map((r) => `<tr>
      <td style="padding:8px 12px 8px 0;border-bottom:1px solid #E5E5EA;color:#6E6E73;width:34%">${escHtml(String(r[0]))}</td>
      <td style="padding:8px 0;border-bottom:1px solid #E5E5EA;font-weight:600">${escHtml(String(r[1]))}</td></tr>`).join('')}</table>
    ${advice.length ? `<h2 style="font-size:17px;margin:26px 0 8px">${escHtml(d.adviceTitle || '')}</h2>
    ${advice.map((a) => `<p style="margin:0 0 10px;font-size:14px"><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${dot[a[0]] || dot.info};margin-right:8px"></span><b>${escHtml(String(a[1]))}</b><br><span style="color:#6E6E73;margin-left:17px">${escHtml(String(a[2]))}</span></p>`).join('')}` : ''}
    <p style="color:#6E6E73;font-size:12px;margin-top:28px">${escHtml(d.note || '')}</p>`;
  const tmp = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await tmp.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const pdf = await tmp.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
    const serial = String(d.serial || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 20);
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: T('Зберегти PDF-звіт'),
      defaultPath: (LANG === 'uk' ? 'Reclaim-zvit' : 'Reclaim-report') + (serial ? '-' + serial : '') + '.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (canceled || !filePath) return { ok: false };
    fs.writeFileSync(filePath, pdf);
    return { ok: true, filePath };
  } finally {
    tmp.destroy();
  }
});

ipcMain.handle('save-proof-pdf', async (_e, data) => {
  const { items = [], serial = '', imei = '' } = data || {};
  const html = `<!doctype html><meta charset="utf-8"><body style="font-family:Segoe UI,Arial,sans-serif;padding:40px;color:#1D1D1F">
    <h1 style="font-weight:600">${T('Докази власності iPhone')}</h1>
    <p style="color:#6E6E73">${T('Складено в Reclaim')} · ${new Date().toLocaleDateString(LOCALES[LANG])}</p>
    <h2>${T('Серійні номери')}</h2>
    <p>${T('Серійний номер')}: <b>${escHtml(serial) || '—'}</b></p>
    <p>IMEI: <b>${escHtml(imei) || '—'}</b></p>
    <h2>${T('Що підготовлено')}</h2>
    <ul>${items.map((i) => `<li>${i.done ? '☑' : '☐'} ${escHtml(T(i.label))}</li>`).join('')}</ul>
    <p style="color:#6E6E73;margin-top:32px">${T('Цей список допомагає підготуватися до звернення в підтримку Apple.')}</p>`;
  const tmp = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await tmp.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const pdf = await tmp.webContents.printToPDF({ pageSize: 'A4' });
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: T('Зберегти пакет доказів'),
      defaultPath: LANG === 'en' ? 'proof-of-ownership.pdf' : LANG === 'ru' ? 'dokazatelstva-vladeniya.pdf' : 'dokazy-vlasnosti.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (canceled || !filePath) return { ok: false };
    fs.writeFileSync(filePath, pdf);
    return { ok: true, filePath };
  } finally {
    tmp.destroy();
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
