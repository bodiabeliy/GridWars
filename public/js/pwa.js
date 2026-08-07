/**
 * PWA: реєстрація service worker, встановлення на пристрій, оновлення.
 *
 * ── ЧОМУ ВЛАСНА КНОПКА ВСТАНОВЛЕННЯ ──────────────────────────────
 * Chrome показує свою підказку рідко й непередбачувано. Перехопивши
 * beforeinstallprompt, ми вирішуємо самі, коли запропонувати — і робимо
 * це не одразу, а після того, як гравець щось зіграв: пропозиція
 * встановити гру, якої людина ще не бачила, майже завжди відхиляється.
 *
 * ── iOS ──────────────────────────────────────────────────────────
 * Safari не підтримує beforeinstallprompt взагалі. Там єдиний шлях —
 * «Поділитися → На екран Home», тож для iOS показуємо інструкцію.
 */

import { t } from './i18n.js';
import { snack } from './core.js';

const DISMISS_KEY = 'plosha.pwa.dismissed';
const DISMISS_DAYS = 14;
// Скільки змістовних дій має зробити гравець, перш ніж пропонувати
// встановлення. Дві — це вже не випадковий візит.
const ENGAGE_BEFORE_PROMPT = 2;

let deferredPrompt = null;
let registration = null;
let engagement = 0;
let bannerShown = false;

// ══════════════════════════════════════════════════════════════
// ВИЯВЛЕННЯ СЕРЕДОВИЩА
// ══════════════════════════════════════════════════════════════
export function isStandalone() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function isIos() {
  const ua = navigator.userAgent || '';
  const iosLike = /iPad|iPhone|iPod/.test(ua);
  // iPadOS 13+ прикидається macOS, тому додатково дивимось на дотик.
  const iPadOs = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  return iosLike || iPadOs;
}

function dismissedRecently() {
  const at = Number(localStorage.getItem(DISMISS_KEY) || 0);
  return at && Date.now() - at < DISMISS_DAYS * 86400000;
}

// ══════════════════════════════════════════════════════════════
// SERVICE WORKER
// ══════════════════════════════════════════════════════════════
async function registerWorker() {
  if (!('serviceWorker' in navigator)) return null;
  // Файл віддається сервером із підставленою версією, тож питаємо
  // мережу про оновлення, а не беремо його ж із HTTP-кешу.
  try {
    registration = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
  } catch (err) {
    console.warn('[pwa] service worker не зареєструвався:', err.message);
    return null;
  }

  // Нова версія готова й чекає — пропонуємо перезавантажитись.
  registration.addEventListener('updatefound', () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed' && navigator.serviceWorker.controller) {
        offerUpdate();
      }
    });
  });

  // Після заміни контролера перезавантажуємось один раз.
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });

  // Раз на годину перевіряємо оновлення: вкладку гри тримають відкритою
  // добами, і без цього гравець сидів би на старій версії.
  setInterval(() => registration.update().catch(() => {}), 3600000);
  return registration;
}

function offerUpdate() {
  const bar = document.createElement('div');
  bar.className = 'pwa-bar';
  bar.innerHTML = `
    <span class="pwa-bar-text">${t('pwa.updateReady')}</span>
    <button class="btn btn-primary btn-sm" id="pwa-update">${t('pwa.updateNow')}</button>
    <button class="btn btn-ghost btn-sm" id="pwa-update-later">${t('pwa.later')}</button>`;
  document.body.appendChild(bar);
  requestAnimationFrame(() => bar.classList.add('show'));

  bar.querySelector('#pwa-update').onclick = () => {
    registration?.waiting?.postMessage('skip-waiting');
    bar.remove();
  };
  bar.querySelector('#pwa-update-later').onclick = () => bar.remove();
}

// ══════════════════════════════════════════════════════════════
// ВСТАНОВЛЕННЯ
// ══════════════════════════════════════════════════════════════

/**
 * Гра повідомляє сюди про змістовні дії. Після кількох таких
 * показуємо пропозицію встановлення — не раніше.
 */
export function noteEngagement() {
  engagement += 1;
  if (engagement >= ENGAGE_BEFORE_PROMPT) maybeShowBanner();
}

export function canInstall() {
  return !!deferredPrompt || (isIos() && !isStandalone());
}

function maybeShowBanner() {
  if (bannerShown || isStandalone() || dismissedRecently()) return;
  if (!deferredPrompt && !isIos()) return;
  bannerShown = true;

  const bar = document.createElement('div');
  bar.className = 'pwa-bar';
  bar.innerHTML = `
    <img class="pwa-bar-icon" src="/icons/icon-192.png" alt="">
    <span class="pwa-bar-text">${t('pwa.installPitch')}</span>
    <button class="btn btn-primary btn-sm" id="pwa-install">${t('pwa.install')}</button>
    <button class="btn btn-ghost btn-sm" id="pwa-dismiss">${t('common.close')}</button>`;
  document.body.appendChild(bar);
  requestAnimationFrame(() => bar.classList.add('show'));

  bar.querySelector('#pwa-dismiss').onclick = () => {
    localStorage.setItem(DISMISS_KEY, String(Date.now()));
    bar.remove();
  };
  bar.querySelector('#pwa-install').onclick = async () => {
    bar.remove();
    await promptInstall();
  };
}

/** Показує системне вікно встановлення або інструкцію для iOS. */
export async function promptInstall() {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    deferredPrompt = null;
    if (outcome === 'accepted') snack(t('pwa.installed'), 'ok');
    else localStorage.setItem(DISMISS_KEY, String(Date.now()));
    return outcome === 'accepted';
  }
  if (isIos()) {
    showIosHint();
    return false;
  }
  snack(t('pwa.installUnavailable'), 'bad');
  return false;
}

function showIosHint() {
  const back = document.getElementById('modal-back');
  const box = document.getElementById('modal-box');
  if (!back || !box) return;
  box.innerHTML = `
    <div class="modal-title">${t('pwa.iosTitle')}</div>
    <div class="auth-note">${t('pwa.iosBody')}</div>
    <ol class="ios-steps">
      <li>${t('pwa.iosStep1')}</li>
      <li>${t('pwa.iosStep2')}</li>
      <li>${t('pwa.iosStep3')}</li>
    </ol>
    <div class="btn-row" style="margin-top:14px">
      <button class="btn btn-primary btn-full" id="ios-close">${t('common.close')}</button>
    </div>`;
  back.classList.add('show');
  box.querySelector('#ios-close').onclick = () => back.classList.remove('show');
}

// ══════════════════════════════════════════════════════════════
// СТАРТ
// ══════════════════════════════════════════════════════════════
export function initPwa() {
  window.addEventListener('beforeinstallprompt', (e) => {
    // Браузер показав би свою підказку одразу; ми хочемо обрати момент.
    e.preventDefault();
    deferredPrompt = e;
    document.body.classList.add('can-install');
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    document.body.classList.remove('can-install');
    localStorage.removeItem(DISMISS_KEY);
    snack(t('pwa.installed'), 'ok');
  });

  if (isStandalone()) document.body.classList.add('standalone');

  registerWorker();

  // Ярлики з манифесту відкривають гру одразу на потрібному екрані.
  const screen = new URLSearchParams(location.search).get('screen');
  if (screen) {
    const map = { daily: 'daily-screen', battle: 'battle-screen', rating: 'rating-screen', clans: 'clans-screen' };
    return map[screen] || null;
  }
  return null;
}
