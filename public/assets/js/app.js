import { api, setCsrfToken, isStaleBuild } from './api.js';
import { renderShell, setActiveNav, updateThemeButton, updateBadges } from './layout.js';
import { initTheme, cycleTheme } from './theme.js';
import { escapeHtml, setAppTimeZone } from './util.js';
import { mountAssistant, unmountAssistant } from './assistant.js';
import { alertDialog } from './dialog.js';
import { skPage } from './skeleton.js';
import { initResponsive } from './responsive.js';
import { initKeyboard } from './osk.js';
import { initBarcodeKeys } from './barcode-keys.js';
import { initKeepScroll } from './keep-scroll.js';

const ROUTE_PERMS = {
    dashboard: 'dashboard.view', sales: 'sales.create', receive: 'receive.create',
    ret: 'return.create', count: 'stockcount.create', consignors: 'consignors.view',
    passbook: 'passbook.view', withdraw: 'withdraw.create', holds: 'hold.manage', reports: 'reports.view',
    settings: 'settings.view', migrations: 'migrations.manage', security: 'migrations.manage', backup: 'migrations.manage', update: 'migrations.manage', devices: 'devices.manage', audit: 'audit.view',
    ai: 'ai.manage', purchase: 'purchase.create', reorder: 'purchase.create', suppliers: 'purchase.create', inventory: 'reports.view', aiusage: 'ai.usage',
    posimport: 'sales.import', drawer: 'sales.create', mysales: 'sales.create', saleedits: 'sales.edit.approve', wages: 'wages.manage', capital: 'capital.manage', closing: 'closing.submit',
    monthclose: 'reports.view', promos: 'reports.view',
    members: 'members.view', member: 'members.view', memberstats: 'members.view', surveys: 'members.view', membersettings: 'members.view',
    mypassbook: 'consignor.portal', myproducts: 'consignor.portal', myrequests: 'consignor.portal',
};

// Pages that are tabs of ตั้งค่าระบบ (views/settings.js) rather than menu items of their own.
const SETTINGS_TABS = ['ai', 'migrations', 'backup', 'security', 'update'];
// Pages that are tabs of แอป Android (views/android.js): the phone app and the POS devices.
const ANDROID_TABS = ['mobileapp', 'devices'];

// Skeleton shape shown while each page loads its data (others: 'list').
const ROUTE_SKELETON = {
    dashboard: 'dashboard', sales: 'pos', reports: 'report', drawer: 'report', closing: 'report', monthclose: 'report', wages: 'report',
    capital: 'report', mysales: 'report', reorder: 'report', aiusage: 'report', passbook: 'report', mypassbook: 'report', withdraw: 'report', holds: 'report',
    settings: 'form', ai: 'form', receive: 'form', ret: 'form', purchase: 'form',
};

const state = { user: null, permissions: [] };
const root = document.getElementById('root');

initTheme();

function currentRoute() {
    const hash = location.hash.replace(/^#\/?/, '');
    const [key, queryStr] = hash.split('?');
    const params = Object.fromEntries(new URLSearchParams(queryStr || ''));
    return { key: key || homeRoute(), params };
}

/** Consignor-only menus have no dashboard; land on their own passbook. */
function homeRoute() {
    return state.permissions.includes('dashboard.view') || !state.permissions.includes('consignor.portal') ? 'dashboard' : 'mypassbook';
}

async function loadView({ key, params }) {
    // The system was updated since this page loaded: start fresh rather than mix old and new files.
    if (isStaleBuild()) {
        location.reload();
        return;
    }
    const view = document.getElementById('view');
    if (!view) return;
    // Admin pages now shown as tabs of ตั้งค่าระบบ: old links and bookmarks land on their tab.
    if (SETTINGS_TABS.includes(key)) {
        history.replaceState(null, '', `#/settings?${new URLSearchParams({ ...params, tab: key })}`);
        return loadView({ key: 'settings', params: { ...params, tab: key } });
    }
    if (ANDROID_TABS.includes(key)) {
        history.replaceState(null, '', `#/android?${new URLSearchParams({ ...params, tab: key })}`);
        return loadView({ key: 'android', params: { ...params, tab: key } });
    }

    if (state.permissions.length && ROUTE_PERMS[key] && !state.permissions.includes(ROUTE_PERMS[key])) {
        view.innerHTML = `<div class="card card-pad">ไม่มีสิทธิ์เข้าถึงหน้านี้</div>`;
        return;
    }

    // ตั้งค่าผู้ช่วย AI has its own menu item, though it is a tab of ตั้งค่าระบบ.
    setActiveNav(key === 'settings' && params.tab === 'ai' ? 'ai' : key);
    view.innerHTML = skPage(ROUTE_SKELETON[key] || 'list');

    try {
        const mod = await import(`./views/${key}.js`);
        await mod.render(view, { user: state.user, permissions: state.permissions, navigate, params });
    } catch (e) {
        console.error(e);
        view.innerHTML = `<div class="card card-pad">ไม่พบหน้านี้ หรือเกิดข้อผิดพลาด: ${escapeHtml(e.message || '')}</div>`;
    }

    refreshBadges();
}

export function navigate(routeKey, params) {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    const target = `#/${routeKey}${qs}`;
    if (location.hash === target) {
        loadView(currentRoute());
    } else {
        location.hash = target;
    }
}

async function refreshBadges() {
    const badges = {};
    try {
        if (state.permissions.includes('withdraw.approve') || state.permissions.includes('withdraw.create')) {
            const wd = await api.get('/withdrawals');
            if (wd.pending_count) badges.withdraw = { count: wd.pending_count, warn: true };
        }
    } catch (e) { /* ignore */ }
    try {
        if (state.permissions.includes('sales.edit.approve')) {
            const se = await api.get('/sale-edits');
            badges.saleedits = { count: se.pending_count, warn: true };
        }
    } catch (e) { /* ignore (e.g. migration not run yet) */ }
    try {
        if (state.permissions.includes('receive.create')) {
            const rq = await api.get('/receive/requests');
            badges.receive = { count: rq.pending_count, warn: true };
        }
    } catch (e) { /* ignore (e.g. migration not run yet) */ }
    updateBadges(badges);
}

// both | password | sso — set by the admin; unknown (API down) = offer both.
let loginMethods = 'both';
// In SSO-only mode the password form is the admin fallback, hidden behind a link.
let adminFormOpen = new URLSearchParams(location.search).get('login') === 'password';

// Sign-in by scanning a QR-Code with a phone that is already signed in (admin switch).
let qrLogin = false;
const QR_LIB = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/+esm';
let qrTimers = [];
function stopQr() {
    qrTimers.forEach((t) => clearInterval(t));
    qrTimers = [];
}

// Inside the mobile app (its browser view adds window.CoacApp): the app signs in again with the device's
// token instead of showing the login form; on a closed or unpaired device the app shows why.
function appReauth() {
    if (!window.CoacApp?.reauth) return false;
    root.innerHTML = '<div class="auth-wrap"><div class="auth-card"><p class="sub">กำลังเข้าสู่ระบบผ่านแอป...</p></div></div>';
    window.CoacApp.reauth(location.hash.replace(/^#\/?/, ''));
    return true;
}

async function showLogin(message) {
    if (appReauth()) return;
    try {
        const m = await api.get('/auth/methods');
        loginMethods = m.login_methods || 'both';
        qrLogin = !!m.qr_login;
    } catch (e) { /* keep last known */ }
    renderLogin(message);
}

/** Shows a fresh sign-in QR-Code, counts down its 5 minutes (then makes a new one) and waits for a phone to approve it. */
async function startQr() {
    stopQr();
    const box = document.getElementById('qr-login');
    if (!box) return;
    let qr;
    try {
        qr = await api.post('/auth/qr');
    } catch (e) {
        box.innerHTML = `<div class="muted" style="font-size:12.5px">${escapeHtml(e.message)}</div>`;
        return;
    }
    const url = `${location.origin}${location.pathname}#/qr-approve?c=${qr.code}`;
    let svg = '';
    try {
        const { default: qrcode } = await import(QR_LIB);
        const code = qrcode(0, 'M');
        code.addData(url);
        code.make();
        svg = code.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
    } catch (e) {
        svg = '<div class="muted" style="font-size:12px">โหลดตัวสร้าง QR-Code ไม่ได้ (ต้องต่ออินเทอร์เน็ต)</div>';
    }
    if (!document.getElementById('qr-login')) return; // left the login page meanwhile
    const ends = Date.now() + qr.expires_in * 1000;
    box.innerHTML = `
      <div class="qr-login-img">${svg}</div>
      <div class="muted" style="font-size:12.5px;text-align:center">เปิดกล้องมือถือที่ลงชื่อเข้าใช้ระบบนี้ไว้แล้ว สแกน QR-Code แล้วกดอนุมัติ</div>
      <div class="muted" style="font-size:12px;text-align:center">QR-Code ใช้ได้อีก <b data-qr-left></b> นาที · เปลี่ยนใหม่ให้อัตโนมัติ</div>`;
    const left = box.querySelector('[data-qr-left]');
    const tick = () => {
        const s = Math.max(0, Math.ceil((ends - Date.now()) / 1000));
        left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        if (s === 0) startQr(); // expired: a new code
    };
    tick();
    let polling = false;
    qrTimers.push(setInterval(tick, 1000), setInterval(async () => {
        if (polling) return;
        polling = true;
        try {
            const res = await api.get('/auth/qr/status');
            if (res.status === 'approved') {
                stopQr();
                onAuthenticated(res);
            } else if (res.status === 'expired' && Date.now() < ends - 2000) {
                startQr(); // the code was used up or cancelled elsewhere
            }
        } catch (e) { /* network hiccup: keep waiting */ }
        polling = false;
    }, 2000));
}

function renderLogin(message) {
    const ssoBtn = (primary) => `<a class="btn ${primary ? '' : 'secondary'}" href="auth/login" style="display:block;text-align:center;text-decoration:none">ลงชื่อเข้าใช้ผ่านระบบ RVC-ONE</a>`;
    const form = (note) => `
        ${note ? `<p class="muted" style="font-size:12.5px;margin:0 0 10px">${note}</p>` : ''}
        <form id="login-form" style="display:flex;flex-direction:column;gap:14px">
          <label class="field">ชื่อผู้ใช้ <input name="username" required autofocus></label>
          <label class="field">รหัสผ่าน <input name="password" type="password" required></label>
          <button type="submit" class="btn">เข้าสู่ระบบ</button>
        </form>`;

    let body;
    if (loginMethods === 'password') {
        body = form();
    } else if (loginMethods === 'sso') {
        body = adminFormOpen
            ? `${form('สำหรับผู้ดูแลระบบ กรณีเข้าสู่ระบบผ่าน RVC-ONE ไม่ได้')}
               <div style="text-align:center;margin-top:14px"><a href="#" id="admin-login-toggle" class="muted" style="font-size:12.5px">← กลับไปเข้าสู่ระบบผ่าน RVC-ONE</a></div>`
            : `${ssoBtn(true)}
               <div style="text-align:center;margin-top:16px"><a href="#" id="admin-login-toggle" class="muted" style="font-size:12.5px">ผู้ดูแลระบบ: ลงชื่อเข้าใช้ด้วยรหัสผ่าน</a></div>`;
    } else {
        body = `${form()}
        <div class="muted" style="text-align:center;font-size:12.5px;margin:14px 0">หรือ</div>
        ${ssoBtn(false)}`;
    }

    root.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card">
        <h1>เข้าสู่ระบบ</h1>
        <p class="sub">ระบบบริหารบัญชี ร้านค้าสหการ</p>
        ${message ? `<div class="error-box" style="margin-bottom:14px">${escapeHtml(message)}</div>` : ''}
        ${body}
        ${qrLogin ? `
          <div class="muted" style="text-align:center;font-size:12.5px;margin:16px 0 10px">หรือ สแกน QR-Code ด้วยมือถือ</div>
          <div id="qr-login" class="qr-login"><div class="muted" style="font-size:12.5px">กำลังสร้าง QR-Code...</div></div>` : ''}
      </div>
    </div>`;
    if (qrLogin) startQr();
    else stopQr();

    document.getElementById('admin-login-toggle')?.addEventListener('click', (e) => {
        e.preventDefault();
        adminFormOpen = !adminFormOpen;
        renderLogin();
    });

    document.getElementById('login-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = new FormData(e.target);
        try {
            const data = await api.post('/auth/login', {
                username: form.get('username'), password: form.get('password'),
            });
            onAuthenticated(data);
        } catch (err) {
            renderLogin(err.message);
        }
    });
}

function onAuthenticated(data) {
    stopQr();
    // A sign-in QR scanned while signed out: back to approving it after signing in.
    try {
        const pendingQr = sessionStorage.getItem('qr-approve');
        sessionStorage.removeItem('qr-approve');
        if (pendingQr && !location.hash.startsWith(pendingQr.split('?')[0])) location.hash = pendingQr;
    } catch (e) { /* private mode */ }
    state.user = data.user;
    state.permissions = data.permissions || [];
    setCsrfToken(data.csrf_token);
    setAppTimeZone(data.timezone);

    renderShell(root, { user: state.user, permissions: state.permissions, impersonator: data.impersonator });

    document.getElementById('theme-toggle').addEventListener('click', () => {
        cycleTheme();
        updateThemeButton();
    });
    // Signed in by the mobile app: it stays signed in while the device is paired (unpair it in the app instead).
    if (data.via_app && !data.impersonator) document.getElementById('logout-btn').style.display = 'none';
    document.getElementById('logout-btn').addEventListener('click', async () => {
        let restored = false;
        try { restored = !!(await api.post('/auth/logout')).restored; } catch (e) { /* ignore */ }
        location.hash = '';
        // Leaving an impersonated account: reload straight back into the admin's own session.
        if (restored) { location.reload(); return; }
        unmountAssistant();
        showLogin();
    });
    document.getElementById('role-switch')?.addEventListener('change', async (e) => {
        try {
            await api.post('/auth/role', { role: e.target.value });
            location.hash = '';
            location.reload();
        } catch (err) {
            alertDialog(err.message, { tone: 'error' });
        }
    });
    document.getElementById('side-nav').addEventListener('click', (e) => {
        const btn = e.target.closest('.nav-btn');
        if (btn) navigate(btn.dataset.route);
    });

    window.addEventListener('hashchange', () => loadView(currentRoute()));
    loadView(currentRoute());

    if (state.permissions.includes('ai.use')) {
        mountAssistant({ user: state.user, permissions: state.permissions, navigate });
    }
}

window.addEventListener('app:unauthorized', () => { unmountAssistant(); if (!appReauth()) renderLogin('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่'); });

initResponsive();
initKeyboard();
initBarcodeKeys();
initKeepScroll();

(async function boot() {
    try {
        const data = await api.get('/auth/me');
        onAuthenticated(data);
    } catch (e) {
        // Scanned a sign-in (or phone-scanner) QR-Code while signed out here: remember it across the sign-in (also via RVC-ONE).
        if (location.hash.startsWith('#/qr-approve') || location.hash.startsWith('#/scanlink') || location.hash.startsWith('#/mobileapp') || location.hash.startsWith('#/android')) {
            try { sessionStorage.setItem('qr-approve', location.hash); } catch (err) { /* private mode */ }
        }
        showLogin();
    }
})();
