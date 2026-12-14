/**
 * Full-screen "working on it" overlay for long requests (อัปเดตระบบ ฯลฯ): a spinner, a running bar,
 * the steps ticking along with time (an estimate: the server reports no progress), the time
 * passed and "do not close this page". showBusy() returns a function that removes it.
 */
import { escapeHtml } from './util.js';

export function showBusy({ title = 'กำลังดำเนินการ', steps = ['กำลังดำเนินการ'], stepSeconds = 6, slowAfter = 90, slowText = '' } = {}) {
    const el = document.createElement('div');
    el.className = 'busy-overlay';
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-live', 'polite');
    el.innerHTML = `
      <div class="busy-box">
        <div class="busy-spin" aria-hidden="true"></div>
        <p class="busy-title">${escapeHtml(title)}</p>
        <div class="busy-step"></div>
        <div class="busy-bar" aria-hidden="true"></div>
        ${steps.length > 1 ? `<ol class="busy-steps">${steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>` : ''}
        <div class="busy-meta">ผ่านไป <span class="busy-time">0:00</span> นาที</div>
        <div class="busy-warn">กรุณาอย่าปิดหรือรีเฟรชหน้านี้จนกว่าจะเสร็จ</div>
      </div>`;
    document.body.appendChild(el);
    const stepEl = el.querySelector('.busy-step');
    const timeEl = el.querySelector('.busy-time');
    const warnEl = el.querySelector('.busy-warn');
    const items = [...el.querySelectorAll('.busy-steps li')];
    let i = 0;
    const mark = () => {
        stepEl.textContent = steps[i] + '…';
        items.forEach((li, k) => { li.className = k < i ? 'done' : k === i ? 'now' : ''; });
    };
    mark();

    // Leaving the page now would not stop the server, but the result would be lost.
    const beforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);

    const start = Date.now();
    const clock = setInterval(() => {
        const s = Math.floor((Date.now() - start) / 1000);
        timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        if (s === slowAfter) warnEl.textContent = slowText || 'ใช้เวลานานกว่าปกติ (เครือข่ายช้า) — ระบบยังทำงานอยู่ กรุณารอ';
    }, 1000);
    // Move on every few seconds, then stay on the last step (never loop back: it would look done).
    const stepper = setInterval(() => {
        if (i >= steps.length - 1) return;
        i++;
        stepEl.classList.add('is-fading');
        setTimeout(() => { mark(); stepEl.classList.remove('is-fading'); }, 300);
    }, stepSeconds * 1000);

    return function hide() {
        clearInterval(clock);
        clearInterval(stepper);
        window.removeEventListener('beforeunload', beforeUnload);
        el.remove();
    };
}
