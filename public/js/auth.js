/**
 * Автентифікація: вікно входу/реєстрації та кабінет акаунта.
 *
 * Це єдине місце, де UI знає про поштові акаунти й сесії — решта екранів
 * лише викликають api.get/api.post і довіряють core.js підняти це вікно,
 * коли сервер відповість 401 account_required (див. setAuthRequiredHandler).
 */

import { t } from './i18n.js';
import {
  state, api, applySession, setAuthRequiredHandler, setProfileChipHandler,
  modal, closeModal, snack, toast, escapeHtml, escapeAttr, fmtDuration, show,
  cosmeticIcon, cosmeticName,
} from './core.js';

// ══════════════════════════════════════════════════════════════
// ВАЛІДАЦІЯ ПАРОЛЯ (дзеркало server/auth.js — для миттєвого фідбеку;
// останнє слово завжди за сервером)
// ══════════════════════════════════════════════════════════════
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

const WEAK_PASSWORDS = new Set([
  'password', '12345678', '123456789', '1234567890', 'qwerty123', 'qwertyui',
  'password1', 'password123', '11111111', '00000000', 'iloveyou', 'admin123',
  'welcome1', 'football', 'baseball', 'sunshine', 'princess', 'superman',
  'qwertyuiop', 'zxcvbnm', 'asdfghjkl', 'ploshcha', 'plosha123',
]);

function emailLocalTokens(email) {
  const local = String(email || '').trim().toLowerCase().split('@')[0] || '';
  return local.split(/[^a-z0-9]+/i).filter((tok) => tok.length >= 4);
}

/**
 * Повертає { score: 0..4, problems: string[] } — score іде в довжину/колір
 * смужки, problems — у підказку. Порожні проблеми не означають "прийнято
 * сервером": сервер додатково перевіряє список найпоширеніших паролів.
 */
function passwordStrength(pw, email) {
  const problems = [];
  if (pw.length < MIN_PASSWORD) problems.push(t('auth.strength.tooShort', { count: MIN_PASSWORD - pw.length }));
  if (pw.length > MAX_PASSWORD) problems.push(t('auth.strength.tooLong'));
  if (pw && /^(.)\1+$/.test(pw)) problems.push(t('auth.strength.allSameChar'));
  if (pw && WEAK_PASSWORDS.has(pw.toLowerCase())) problems.push(t('auth.strength.common'));

  const tokens = emailLocalTokens(email);
  const lower = pw.toLowerCase();
  if (pw && tokens.some((tok) => lower.includes(tok))) problems.push(t('auth.strength.hasEmail'));

  let variety = 0;
  if (/[a-zа-яіїєґ]/.test(pw)) variety++;
  if (/[A-ZА-ЯІЇЄҐ]/.test(pw)) variety++;
  if (/[0-9]/.test(pw)) variety++;
  if (/[^a-zA-Zа-яА-ЯіІїЇєЄґҐ0-9]/.test(pw)) variety++;

  let score = 0;
  if (pw.length >= MIN_PASSWORD) score++;
  if (pw.length >= 12) score++;
  if (variety >= 2) score++;
  if (variety >= 3 && pw.length >= 12) score++;
  // Явні провали (спільний з поштою фрагмент, повторення, поширений пароль)
  // одразу тягнуть смужку в мінімум — інакше довгий "aaaaaaaaaaaa" виглядав би надійним.
  if (problems.some((p) => p !== t('auth.strength.tooShort', { count: MIN_PASSWORD - pw.length })) && pw.length >= MIN_PASSWORD) {
    score = Math.min(score, 1);
  }

  return { score, problems };
}

const STRENGTH_COLORS = ['#ff4d4d', '#ff4d4d', '#fb923c', '#f5c518', '#34d399'];
const STRENGTH_WIDTH = [8, 25, 50, 75, 100];

function renderPwMeter(box, pw, email) {
  const fill = box.querySelector('.pw-meter-fill');
  const hint = box.querySelector('.pw-hint');
  if (!fill || !hint) return { score: 0, problems: [] };
  const { score, problems } = passwordStrength(pw, email);
  fill.style.width = `${pw ? STRENGTH_WIDTH[score] : 0}%`;
  fill.style.background = STRENGTH_COLORS[score];
  hint.textContent = pw
    ? (problems[0] || (score >= 3 ? t('auth.strength.strong') : t('auth.strength.weak')))
    : t('auth.strength.hint', { min: MIN_PASSWORD });
  return { score, problems };
}

/** Клієнтська перевірка перед відправкою — щоб не смикати сервер даремно. */
function clientPasswordError(pw, email) {
  if (pw.length < MIN_PASSWORD) return t('auth.error.passwordTooShort', { min: MIN_PASSWORD });
  if (pw.length > MAX_PASSWORD) return t('auth.error.passwordTooLong');
  if (/^(.)\1+$/.test(pw)) return t('auth.error.passwordAllSameChar');
  if (WEAK_PASSWORDS.has(pw.toLowerCase())) return t('auth.error.passwordCommon');
  const tokens = emailLocalTokens(email);
  const lower = pw.toLowerCase();
  if (tokens.some((tok) => lower.includes(tok))) return t('auth.error.passwordHasEmail');
  return null;
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
function clientEmailError(email) {
  const clean = String(email || '').trim();
  if (!clean) return t('auth.error.emailRequired');
  if (clean.length > 254) return t('auth.error.emailTooLong');
  if (!EMAIL_RE.test(clean)) return t('auth.error.emailInvalid');
  return null;
}

// ══════════════════════════════════════════════════════════════
// ДОПОМІЖНЕ
// ══════════════════════════════════════════════════════════════

/** "Спробуй через 2 хв." / "Спробуй через 45 с." — узгоджено з текстом сервера. */
function retryAfterText(ms) {
  if (!(ms > 0)) return '';
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) return t('auth.retryAfterSec', { seconds: totalSec });
  return t('auth.retryAfterMin', { minutes: Math.ceil(totalSec / 60) });
}

/** Чи є в гостя прогрес, який шкода втратити при реєстрації. */
function hasKeepworthyProgress(p) {
  return !!p && (p.rating > 0 || p.dailyPlayed > 0 || !!p.clan);
}

/** Прибирає версії з User-Agent — лишає впізнавану суть без сміття. */
function shortUa(ua) {
  if (!ua) return t('common.unknown');
  const s = String(ua);
  const browser = /Edg\//.test(s) ? 'Edge'
    : /OPR\//.test(s) ? 'Opera'
    : /Chrome\//.test(s) ? 'Chrome'
    : /Firefox\//.test(s) ? 'Firefox'
    : /Safari\//.test(s) ? 'Safari'
    : 'Browser';
  const os = /Windows/.test(s) ? 'Windows'
    : /Android/.test(s) ? 'Android'
    : /iPhone|iPad|iOS/.test(s) ? 'iOS'
    : /Mac OS X/.test(s) ? 'macOS'
    : /Linux/.test(s) ? 'Linux'
    : '';
  return os ? `${browser} · ${os}` : browser;
}

// ══════════════════════════════════════════════════════════════
// ВІКНО ВХОДУ / РЕЄСТРАЦІЇ
// ══════════════════════════════════════════════════════════════

// Якщо дві дії одночасно впираються в 401 (наприклад подвійний клік по
// двох кнопках), core.js викличе обробник двічі. Без цього прапорця це
// перемалювало б форму під пальцями гравця і навісило б два спостерігачі
// на той самий #modal-back. Тому другий виклик просто чекає на перший.
let pendingAuthPromise = null;

/**
 * Показує модальне вікно входу/реєстрації.
 *
 * Повертає Promise<boolean>: true, якщо гравець вийшов із вікна залогиненим.
 * Викликається як напряму (клік на чіп-гостя), так і автоматично з core.js,
 * коли будь-яка дія впирається в 401 account_required — тому проміс НІКОЛИ
 * не повинен лишитися підвішеним, інакше застрягне й дія, що його чекає.
 */
export function openAuthModal(reasonText) {
  if (pendingAuthPromise) return pendingAuthPromise;
  pendingAuthPromise = openAuthModalInternal(reasonText).finally(() => {
    pendingAuthPromise = null;
  });
  return pendingAuthPromise;
}

function openAuthModalInternal(reasonText) {
  return new Promise((resolve) => {
    let settled = false;
    let observer = null;

    // Єдина точка виходу з проміса — гарантує однократний виклик resolve
    // і завжди прибирає спостерігач, незалежно від того, як завершилось вікно.
    function finish(signedIn) {
      if (settled) return;
      settled = true;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      resolve(signedIn);
    }

    let tab = 'login';
    let submitting = false;

    function render(box) {
      const guestNote = hasKeepworthyProgress(state.profile)
        ? `<div class="auth-note">
             ${t('auth.guestNote.prefix')} <b>${escapeHtml(state.profile.name)}</b>,
             ${t('auth.guestNote.rating')} <b>${state.profile.rating}</b>${state.profile.clan ? `, ${t('auth.guestNote.clan')} <b>${escapeHtml(state.profile.clan.tag)}</b>` : ''} —
             ${t('auth.guestNote.suffix')}
           </div>`
        : '';

      box.innerHTML = `
        <div class="modal-title">${tab === 'login' ? t('auth.modal.titleLogin') : t('auth.modal.titleRegister')}</div>
        ${reasonText ? `<div class="auth-note">${escapeHtml(reasonText)}</div>` : ''}
        <div class="auth-tabs">
          <button class="auth-tab${tab === 'login' ? ' active' : ''}" id="at-login">${t('auth.tabs.login')}</button>
          <button class="auth-tab${tab === 'register' ? ' active' : ''}" id="at-register">${t('auth.tabs.register')}</button>
        </div>
        <div id="auth-err" class="auth-error" style="display:none"></div>
        ${tab === 'register' ? guestNote : ''}
        ${tab === 'login' ? loginFormHtml() : registerFormHtml()}
      `;

      box.querySelector('#at-login').onclick = () => { tab = 'login'; render(box); };
      box.querySelector('#at-register').onclick = () => { tab = 'register'; render(box); };

      if (tab === 'login') wireLoginForm(box);
      else wireRegisterForm(box);
    }

    function loginFormHtml() {
      return `
        <div class="field">
          <label>${t('auth.field.email')}</label>
          <input type="email" id="au-email" autocomplete="email" placeholder="${t('auth.field.emailPlaceholder')}">
        </div>
        <div class="field">
          <label>${t('auth.field.password')}</label>
          <input type="password" id="au-password" autocomplete="current-password">
        </div>
        <div class="btn-row" style="margin-top:6px">
          <button class="btn btn-primary btn-full" id="au-submit">${t('auth.button.login')}</button>
        </div>
      `;
    }

    function registerFormHtml() {
      const prefillName = state.profile?.isGuest ? state.profile.name : '';
      return `
        <div class="field">
          <label>${t('auth.field.email')}</label>
          <input type="email" id="au-email" autocomplete="email" placeholder="${t('auth.field.emailPlaceholder')}">
        </div>
        <div class="field">
          <label>${t('auth.field.password')}</label>
          <input type="password" id="au-password" autocomplete="new-password">
          <div class="pw-meter"><div class="pw-meter-fill"></div></div>
          <div class="pw-hint">${t('auth.strength.hint', { min: MIN_PASSWORD })}</div>
        </div>
        <div class="field">
          <label>${t('auth.field.name')} <span class="muted">${t('auth.field.nameOptional')}</span></label>
          <input type="text" id="au-name" maxlength="20" value="${escapeAttr(prefillName)}" placeholder="${t('auth.field.namePlaceholder')}">
        </div>
        <div class="btn-row" style="margin-top:6px">
          <button class="btn btn-primary btn-full" id="au-submit">${t('auth.button.register')}</button>
        </div>
      `;
    }

    function showError(box, message) {
      const el = box.querySelector('#auth-err');
      if (!el) return;
      if (message) {
        el.textContent = message;
        el.style.display = '';
      } else {
        el.style.display = 'none';
      }
    }

    function setSubmitting(box, on, label) {
      submitting = on;
      const btn = box.querySelector('#au-submit');
      if (!btn) return;
      btn.disabled = on;
      btn.textContent = on ? t('auth.button.waiting') : label;
    }

    async function handleSuccess(box, data, successMessage) {
      applySession(data);
      closeModal();
      snack(successMessage, 'ok');
      if (data.claimed) {
        toast('🎁', t('auth.toast.progressClaimed'), t('auth.toast.progressClaimedBody'), 'var(--green)');
      }
      finish(true);
    }

    function wireLoginForm(box) {
      const emailEl = box.querySelector('#au-email');
      const pwEl = box.querySelector('#au-password');
      const submitBtn = box.querySelector('#au-submit');

      async function submit() {
        if (submitting) return;
        showError(box, '');
        const email = emailEl.value.trim();
        const password = pwEl.value;
        if (!email || !password) {
          showError(box, t('auth.error.fillEmailPassword'));
          return;
        }
        setSubmitting(box, true, t('auth.button.login'));
        try {
          const data = await api.rawPost('/api/auth/login', { email, password });
          await handleSuccess(box, data, t('auth.snack.loggedIn'));
        } catch (err) {
          const extra = err.status === 429 ? ` ${retryAfterText(err.payload?.retryAfterMs)}` : '';
          showError(box, `${err.message}${extra}`);
          setSubmitting(box, false, t('auth.button.login'));
        }
      }

      submitBtn.onclick = submit;
      [emailEl, pwEl].forEach((el) => {
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); submit(); }
        });
      });
      emailEl.focus();
    }

    function wireRegisterForm(box) {
      const emailEl = box.querySelector('#au-email');
      const pwEl = box.querySelector('#au-password');
      const nameEl = box.querySelector('#au-name');
      const submitBtn = box.querySelector('#au-submit');

      pwEl.addEventListener('input', () => renderPwMeter(box, pwEl.value, emailEl.value));
      emailEl.addEventListener('input', () => renderPwMeter(box, pwEl.value, emailEl.value));

      async function submit() {
        if (submitting) return;
        showError(box, '');
        const email = emailEl.value.trim();
        const password = pwEl.value;
        const name = nameEl.value.trim();

        const emailErr = clientEmailError(email);
        if (emailErr) { showError(box, emailErr); return; }
        const pwErr = clientPasswordError(password, email);
        if (pwErr) { showError(box, pwErr); return; }

        setSubmitting(box, true, t('auth.button.register'));
        try {
          const data = await api.rawPost('/api/auth/register', {
            email, password, name: name || undefined,
          });
          await handleSuccess(box, data, t('auth.snack.registered'));
        } catch (err) {
          const extra = err.status === 429 ? ` ${retryAfterText(err.payload?.retryAfterMs)}` : '';
          showError(box, `${err.message}${extra}`);
          setSubmitting(box, false, t('auth.button.register'));
        }
      }

      submitBtn.onclick = submit;
      [emailEl, pwEl, nameEl].forEach((el) => {
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); submit(); }
        });
      });
      emailEl.focus();
    }

    modal('', render);

    // main.js уже вішає закриття #modal-back на клік бекдропу й Escape, але
    // саме тут ми маємо ДІЗНАТИСЯ про це закриття, щоб не лишити проміс
    // висіти вічно. Спостерігаємо за втратою класу show.
    const back = document.getElementById('modal-back');
    if (back) {
      observer = new MutationObserver(() => {
        if (!back.classList.contains('show')) finish(false);
      });
      observer.observe(back, { attributes: true, attributeFilter: ['class'] });
    } else {
      // Немає бекдропу на сторінці — нема за чим спостерігати, але
      // проміс все одно мусить колись розвʼязатись.
      finish(false);
    }
  });
}

// ══════════════════════════════════════════════════════════════
// КАБІНЕТ АКАУНТА
// ══════════════════════════════════════════════════════════════

export function openAccountModal() {
  const p = state.profile;
  if (!p) return;
  render();

  function render() {
    modal(accountHtml(state.profile), (box) => wireAccount(box));
  }

  function accountHtml(profile) {
    const emailBadge = profile.emailVerified
      ? `<span class="small" style="color:var(--green)">${t('auth.account.emailVerified')}</span>`
      : `<span class="small" style="color:var(--orange)">${t('auth.account.emailUnverified')}</span>`;

    const unverifiedNote = !profile.emailVerified
      ? `<div class="auth-note">${t('auth.account.unverifiedNote')}</div>`
      : '';

    const cosmeticsHtml = (profile.cosmetics || []).length
      ? `<div class="panel-title">${t('auth.account.rewards')}</div>
         <div class="cosmetic-strip" style="margin-bottom:14px">${profile.cosmetics
           .map((c) => `<span class="cosmetic">${cosmeticIcon(c)} ${cosmeticName(c)}</span>`)
           .join('')}</div>`
      : '';

    return `
      <div class="modal-title">${t('auth.modal.account')}</div>
      <div class="field">
        <label>${t('auth.field.name')}</label>
        <input type="text" id="ac-name" maxlength="20" value="${escapeAttr(profile.name)}">
      </div>
      <div class="field">
        <label>${t('auth.field.email')}</label>
        <div class="row" style="gap:8px">
          <span>${escapeHtml(profile.email || '—')}</span>
          ${emailBadge}
        </div>
      </div>
      ${unverifiedNote}
      <div class="stat-grid" style="margin:14px 0">
        <div class="stat"><div class="stat-label">${t('auth.account.stats.rating')}</div><div class="stat-value gold">${profile.rating}</div></div>
        <div class="stat"><div class="stat-label">${t('auth.account.stats.streak')}</div><div class="stat-value">${profile.dailyStreak}</div></div>
        <div class="stat"><div class="stat-label">${t('auth.account.stats.bestStreak')}</div><div class="stat-value">${profile.bestDailyStreak}</div></div>
        <div class="stat"><div class="stat-label">${t('auth.account.stats.challenges')}</div><div class="stat-value">${profile.dailyPlayed}</div></div>
        <div class="stat"><div class="stat-label">${t('auth.account.stats.pixels')}</div><div class="stat-value">${profile.battlePixels}</div></div>
      </div>
      ${cosmeticsHtml}

      <div class="btn-row" style="margin-bottom:10px">
        <button class="btn btn-outline btn-sm" id="ac-save-name">${t('auth.button.saveName')}</button>
        <button class="btn btn-outline btn-sm" id="ac-toggle-pw">${t('auth.button.changePassword')}</button>
        <button class="btn btn-outline btn-sm" id="ac-toggle-sessions">${t('auth.button.sessions')}</button>
      </div>

      <div id="ac-pw-box" style="display:none"></div>
      <div id="ac-sessions-box" style="display:none"></div>

      <div class="btn-row" style="margin-top:16px">
        <button class="btn btn-outline bad" id="ac-logout">${t('auth.button.logout')}</button>
        <button class="btn btn-ghost" id="ac-close">${t('auth.button.close')}</button>
      </div>
    `;
  }

  function wireAccount(box) {
    const closeBtn = box.querySelector('#ac-close');
    if (closeBtn) closeBtn.onclick = closeModal;

    wireNameSave(box);
    wirePasswordToggle(box);
    wireSessionsToggle(box);
    wireLogout(box);
  }

  function wireNameSave(box) {
    const saveBtn = box.querySelector('#ac-save-name');
    const nameInput = box.querySelector('#ac-name');
    if (!saveBtn || !nameInput) return;
    saveBtn.onclick = async () => {
      const name = nameInput.value.trim();
      if (!name) return;
      saveBtn.disabled = true;
      try {
        const data = await api.post('/api/me/name', { name });
        state.profile = data.profile;
        render();
        snack(t('auth.snack.nameSaved'), 'ok');
      } catch (err) {
        snack(err.message, 'bad');
        saveBtn.disabled = false;
      }
    };
  }

  // ── Зміна пароля ──────────────────────────────────────────────
  function wirePasswordToggle(box) {
    const toggleBtn = box.querySelector('#ac-toggle-pw');
    const pwBox = box.querySelector('#ac-pw-box');
    if (!toggleBtn || !pwBox) return;

    toggleBtn.onclick = () => {
      const opening = pwBox.style.display === 'none';
      pwBox.style.display = opening ? '' : 'none';
      if (opening) renderPasswordForm(pwBox);
    };
  }

  function renderPasswordForm(pwBox) {
    pwBox.innerHTML = `
      <div class="auth-note">${t('auth.account.changePasswordNote')}</div>
      <div class="field">
        <label>${t('auth.field.currentPassword')}</label>
        <input type="password" id="pw-current" autocomplete="current-password">
      </div>
      <div class="field">
        <label>${t('auth.field.newPassword')}</label>
        <input type="password" id="pw-new" autocomplete="new-password">
        <div class="pw-meter"><div class="pw-meter-fill"></div></div>
        <div class="pw-hint">${t('auth.strength.hint', { min: MIN_PASSWORD })}</div>
      </div>
      <div class="field">
        <label>${t('auth.field.confirmPassword')}</label>
        <input type="password" id="pw-confirm" autocomplete="new-password">
      </div>
      <div id="pw-err" class="auth-error" style="display:none"></div>
      <div class="btn-row" style="margin-bottom:10px">
        <button class="btn btn-primary btn-sm" id="pw-submit">${t('auth.button.submitChangePassword')}</button>
      </div>
    `;

    const curEl = pwBox.querySelector('#pw-current');
    const newEl = pwBox.querySelector('#pw-new');
    const confirmEl = pwBox.querySelector('#pw-confirm');
    const errEl = pwBox.querySelector('#pw-err');
    const submitBtn = pwBox.querySelector('#pw-submit');

    newEl.addEventListener('input', () => renderPwMeter(pwBox, newEl.value, state.profile?.email));

    function setErr(msg) {
      if (!errEl) return;
      errEl.textContent = msg || '';
      errEl.style.display = msg ? '' : 'none';
    }

    let submitting = false;
    async function submit() {
      if (submitting) return;
      setErr('');
      const currentPassword = curEl.value;
      const newPassword = newEl.value;
      const confirm = confirmEl.value;

      if (!currentPassword) { setErr(t('auth.error.currentPasswordRequired')); return; }
      const pwErr = clientPasswordError(newPassword, state.profile?.email);
      if (pwErr) { setErr(pwErr); return; }
      if (newPassword !== confirm) { setErr(t('auth.error.passwordsMismatch')); return; }

      submitting = true;
      submitBtn.disabled = true;
      submitBtn.textContent = t('auth.button.waiting');
      try {
        const data = await api.rawPost('/api/auth/password', { currentPassword, newPassword });
        snack(
          data.closedSessions > 0
            ? t('auth.snack.passwordChangedSessions', { count: data.closedSessions })
            : t('auth.snack.passwordChanged'),
          'ok'
        );
        pwBox.style.display = 'none';
        pwBox.innerHTML = '';
      } catch (err) {
        setErr(err.message);
        submitting = false;
        submitBtn.disabled = false;
        submitBtn.textContent = t('auth.button.submitChangePassword');
      }
    }

    submitBtn.onclick = submit;
    [curEl, newEl, confirmEl].forEach((el) => {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
      });
    });
  }

  // ── Активні сесії ─────────────────────────────────────────────
  function wireSessionsToggle(box) {
    const toggleBtn = box.querySelector('#ac-toggle-sessions');
    const sessBox = box.querySelector('#ac-sessions-box');
    if (!toggleBtn || !sessBox) return;

    toggleBtn.onclick = () => {
      const opening = sessBox.style.display === 'none';
      sessBox.style.display = opening ? '' : 'none';
      if (opening) loadSessions(sessBox);
    };
  }

  async function loadSessions(sessBox) {
    sessBox.innerHTML = `<div class="small muted" style="padding:8px 0">${t('auth.sessions.loading')}</div>`;
    try {
      const data = await api.rawGet('/api/auth/sessions');
      renderSessions(sessBox, data.sessions || []);
    } catch (err) {
      sessBox.innerHTML = `<div class="small" style="color:var(--mine)">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderSessions(sessBox, sessions) {
    const now = Date.now();
    const rowsHtml = sessions.length
      ? sessions.map((s) => `
          <div class="session-row${s.current ? ' current' : ''}">
            <div class="session-meta">
              <div class="session-ua">${escapeHtml(shortUa(s.ua))}${s.current ? ` · ${t('auth.sessions.current')}` : ''}</div>
              <div class="session-when">${t('auth.sessions.lastSeen', { time: fmtDuration(now - s.lastSeenAt) })}${s.ip ? ` · ${escapeHtml(s.ip)}` : ''}</div>
            </div>
          </div>
        `).join('')
      : `<div class="small muted">${t('auth.sessions.empty')}</div>`;

    sessBox.innerHTML = `
      <div class="panel-title" style="margin-top:10px">${t('auth.sessions.title')}</div>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px">${rowsHtml}</div>
      <div class="btn-row" style="margin-bottom:10px">
        <button class="btn btn-outline btn-sm" id="sess-revoke">${t('auth.button.revokeOthers')}</button>
      </div>
    `;

    const revokeBtn = sessBox.querySelector('#sess-revoke');
    if (revokeBtn) {
      revokeBtn.onclick = async () => {
        revokeBtn.disabled = true;
        revokeBtn.textContent = t('auth.button.waiting');
        try {
          const data = await api.rawPost('/api/auth/sessions/revoke', {});
          snack(data.closed > 0 ? t('auth.sessions.closedCount', { count: data.closed }) : t('auth.sessions.noOther'), 'ok');
          await loadSessions(sessBox);
        } catch (err) {
          snack(err.message, 'bad');
          revokeBtn.disabled = false;
          revokeBtn.textContent = t('auth.button.revokeOthers');
        }
      };
    }
  }

  // ── Вихід ─────────────────────────────────────────────────────
  function wireLogout(box) {
    const logoutBtn = box.querySelector('#ac-logout');
    if (!logoutBtn) return;
    logoutBtn.onclick = async () => {
      logoutBtn.disabled = true;
      try {
        await api.rawPost('/api/auth/logout', {});
        // Після виходу кука мертва — /api/session видасть свіжий гостьовий профіль.
        const data = await api.rawPost('/api/session', {});
        applySession(data);
        closeModal();
        show('hub-screen');
        snack(t('auth.snack.loggedOut'), 'ok');
      } catch (err) {
        snack(err.message, 'bad');
        logoutBtn.disabled = false;
      }
    };
  }
}

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════

export function initAuth() {
  // Коли будь-яка рейтингова дія впирається в 401 account_required,
  // core.js чекає саме на цей проміс, щоб вирішити, повторювати запит чи ні.
  setAuthRequiredHandler((reason) => openAuthModal(reason));

  // Клік по чіпу в шапці: гостю — вхід/реєстрація, власнику акаунта — кабінет.
  setProfileChipHandler(() => {
    if (state.profile?.isGuest) openAuthModal().catch(() => {});
    else openAccountModal();
  });
}
