// Firebase App Check: يثبت أن الطلبات تأتي من تطبيقك الحقيقي (alburaqtaxi.com) لا من سكربتات.
// يعمل فقط إن وُضع مفتاح reCAPTCHA في متغير Vercel: REACT_APP_APPCHECK_KEY — وإلا يُتجاهل (لا يكسر شيئاً).
import { getApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaV3Provider } from "firebase/app-check";

export function initAppCheck() {
  const key = process.env.REACT_APP_APPCHECK_KEY;
  if (!key) return;
  try {
    if (process.env.REACT_APP_APPCHECK_DEBUG === "1") self.FIREBASE_APPCHECK_DEBUG_TOKEN = true; // للتجارب فقط
    initializeAppCheck(getApp(), { provider: new ReCaptchaV3Provider(key), isTokenAutoRefreshEnabled: true });
  } catch (e) { console.warn("AppCheck:", e && e.message); }
}
