// عروض السائقين المضادة (نمط inDrive) + عناصر الرئيسية: شريط تنقل سفلي، بطاقة دعوة، شريط أمان، شارة المؤسّس
import { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { collection, doc, onSnapshot, setDoc, deleteDoc, serverTimestamp, limit, query } from "firebase/firestore";
import { db } from "./firebase";
import { SupportItems, DragSheet } from "./Support";

export const OFFER_SECONDS = 45;          // مدة بقاء عرض السائق
export const OFFER_MAX_PCT = 30;           // أقصى زيادة فوق سعر الراكب (تطابق قواعد Firestore)

const T = {
  ar: { offers: "عروض السائقين", wait: "بانتظار عروض السائقين…", accept: "قبول", decline: "رفض", more: "فوق سعرك", same: "بسعرك", sec: "ث",
        mk: "اقترح سعراً", send: "أرسل العرض", sent: "تم إرسال عرضك", left: "ينتهي خلال", cancel: "سحب العرض", up: "+", pick: "اختر سعرك (زيادة طفيفة)",
        founder: "سائق مؤسِّس", nav: ["الرئيسية", "رحلاتي", "المحفظة", "حسابي"], acct: "حسابي", lang: "اللغة", logout: "تسجيل الخروج", close: "إغلاق",
        inviteT: "ادعُ صديقاً واربح", inviteS: "شارك رمزك: يربح كلاكما نقاطاً", share: "شارك", copied: "تم النسخ ✅", code: "رمزك",
        safe: ["سائقون موثّقون", "رمز ركوب", "تتبّع لأهلك"], shareRide: "📤 شارك: وصلت بأمان", shareTxt: "وصلت بأمان مع البراق 🚕✨ حمّل التطبيق:" },
  fr: { offers: "Offres des chauffeurs", wait: "En attente des offres…", accept: "Accepter", decline: "Refuser", more: "au-dessus", same: "à votre prix", sec: "s",
        mk: "Proposer un prix", send: "Envoyer l'offre", sent: "Offre envoyée", left: "expire dans", cancel: "Retirer", up: "+", pick: "Choisissez votre prix (légère hausse)",
        founder: "Chauffeur fondateur", nav: ["Accueil", "Courses", "Portefeuille", "Compte"], acct: "Mon compte", lang: "Langue", logout: "Se déconnecter", close: "Fermer",
        inviteT: "Invitez un ami et gagnez", inviteS: "Partagez votre code : vous gagnez tous deux des points", share: "Partager", copied: "Copié ✅", code: "Votre code",
        safe: ["Chauffeurs vérifiés", "Code de montée", "Suivi pour vos proches"], shareRide: "📤 Partager : bien arrivé", shareTxt: "Bien arrivé avec AL-BURAQ 🚕✨ Téléchargez l'app :" },
  en: { offers: "Driver offers", wait: "Waiting for driver offers…", accept: "Accept", decline: "Decline", more: "above yours", same: "your price", sec: "s",
        mk: "Counter-offer", send: "Send offer", sent: "Offer sent", left: "expires in", cancel: "Withdraw", up: "+", pick: "Pick your price (small increase)",
        founder: "Founding driver", nav: ["Home", "Trips", "Wallet", "Account"], acct: "My account", lang: "Language", logout: "Log out", close: "Close",
        inviteT: "Invite a friend & earn", inviteS: "Share your code: you both earn points", share: "Share", copied: "Copied ✅", code: "Your code",
        safe: ["Verified drivers", "Ride code", "Live tracking for family"], shareRide: "📤 Share: arrived safely", shareTxt: "Arrived safely with AL-BURAQ 🚕✨ Get the app:" },
};
const tr = (lang) => T[lang] || T.ar;
const APP_URL = "https://alburaqtaxi.com";

// ---------- مؤقت يتحدّث كل 250ms ----------
function useNow(ms = 250) {
  const [n, setN] = useState(Date.now());
  useEffect(() => { const i = setInterval(() => setN(Date.now()), ms); return () => clearInterval(i); }, [ms]);
  return n;
}

// ---------- الراكب: قائمة عروض السائقين ----------
export function OffersList({ bookingId, basePrice, C, lang = "ar", onAccept }) {
  const t = tr(lang);
  const [offers, setOffers] = useState([]);
  const [busy, setBusy] = useState("");
  const now = useNow();
  useEffect(() => {
    if (!bookingId) return;
    return onSnapshot(query(collection(db, "bookings", bookingId, "offers"), limit(20)), (s) => setOffers(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {});
  }, [bookingId]);
  const live = useMemo(() => offers.filter((o) => (o.expiresAtMs || 0) > now).sort((a, b) => a.price - b.price), [offers, now]);
  const decline = async (o) => { try { await deleteDoc(doc(db, "bookings", bookingId, "offers", o.id)); } catch (e) {} };
  const accept = async (o) => { setBusy(o.id); try { await onAccept(o); } catch (e) { setBusy(""); } };
  if (!live.length) return null;
  return (
    <div style={{ margin: "14px 20px 0" }}>
      <div style={{ fontWeight: 900, fontSize: 15, color: C.text, marginBottom: 8 }}>💬 {t.offers} ({live.length})</div>
      {live.map((o) => {
        const total = (o.durationMs || OFFER_SECONDS * 1000), left = Math.max(0, o.expiresAtMs - now), pct = Math.min(100, (left / total) * 100);
        const diff = Math.round(o.price - basePrice);
        return (
          <div key={o.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 18, padding: 12, marginBottom: 10, boxShadow: C.shadow, overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ width: 52, height: 52, borderRadius: "50%", background: C.soft, overflow: "hidden", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22 }}>
                {o.photo ? <img src={o.photo} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : "🧑"}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 800, fontSize: 14, color: C.text, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {o.name || "—"}{o.rating ? <span style={{ fontSize: 12, color: C.gold }}>⭐ {Number(o.rating).toFixed(1)}</span> : null}
                  {o.founder && <span style={{ fontSize: 10, background: "#fff1c2", color: "#7a5200", borderRadius: 8, padding: "2px 6px", fontWeight: 800 }}>🏅 {t.founder}</span>}
                </div>
                <div style={{ fontSize: 12, color: C.textMuted, marginTop: 2 }}>🚗 {[o.carBrand, o.carModel, o.carColor].filter(Boolean).join(" ")}</div>
              </div>
              <div style={{ textAlign: "center" }}>
                <div style={{ fontWeight: 900, fontSize: 19, color: C.text }}>{o.price} <span style={{ fontSize: 11 }}>DA</span></div>
                <div style={{ fontSize: 10.5, color: diff > 0 ? C.orange : C.ok, fontWeight: 700 }}>{diff > 0 ? `+${diff} ${t.more}` : t.same}</div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button onClick={() => decline(o)} disabled={busy === o.id} style={{ flex: 1, background: C.redLight, border: "none", borderRadius: 12, padding: "11px", color: C.red, fontFamily: "inherit", fontWeight: 800, cursor: "pointer" }}>✖ {t.decline}</button>
              <button onClick={() => accept(o)} disabled={!!busy} style={{ flex: 2, background: C.grad, border: "none", borderRadius: 12, padding: "11px", color: "#fff", fontFamily: "inherit", fontWeight: 900, cursor: "pointer", opacity: busy && busy !== o.id ? 0.5 : 1 }}>✔ {t.accept} · {Math.ceil(left / 1000)}{t.sec}</button>
            </div>
            <div style={{ height: 4, background: C.soft, borderRadius: 3, marginTop: 10, overflow: "hidden" }}>
              <div style={{ width: `${pct}%`, height: "100%", background: pct < 25 ? C.red : C.green, transition: "width .25s linear" }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------- السائق: اقتراح سعر على طلب ----------
function thumb(src, px = 96) {
  return new Promise((res) => {
    if (!src) return res(null);
    const im = new Image();
    im.onload = () => { try { const c = document.createElement("canvas"); const s = Math.min(1, px / Math.max(im.width, im.height)); c.width = Math.round(im.width * s); c.height = Math.round(im.height * s); c.getContext("2d").drawImage(im, 0, 0, c.width, c.height); res(c.toDataURL("image/jpeg", 0.6)); } catch (e) { res(null); } };
    im.onerror = () => res(null); im.src = src;
  });
}
export function DriverOfferBox({ booking, uid, data, C, mine, onSent, lang = "ar" }) {
  const t = tr(lang);
  const base = Math.round(Number(booking.price) || 0);
  const choices = [10, 20, 30].map((p) => ({ p, v: Math.min(Math.round((base * (1 + p / 100)) / 10) * 10, Math.floor(base * (1 + OFFER_MAX_PCT / 100))) })).filter((x) => x.v > base);
  const [sel, setSel] = useState(choices[0]?.v || 0);
  const [busy, setBusy] = useState(false);
  const now = useNow(500);
  const left = mine ? Math.max(0, mine - now) : 0;
  const send = async () => {
    if (!sel || busy) return; setBusy(true);
    try {
      const photo = await thumb(data?.selfieUrl);
      const exp = Date.now() + OFFER_SECONDS * 1000;
      await setDoc(doc(db, "bookings", booking.id, "offers", uid), {
        driverId: uid, price: sel, expiresAtMs: exp, durationMs: OFFER_SECONDS * 1000, createdAt: serverTimestamp(),
        name: (data?.name || "السائق").slice(0, 40), carBrand: data?.carBrand || "", carModel: data?.carModel || "", carColor: data?.carColor || "",
        rating: data?.rating || 0, photo: photo || null, founder: data?.founder === true,
      });
      onSent && onSent(booking.id, exp);
    } catch (e) { alert("تعذّر إرسال العرض"); }
    setBusy(false);
  };
  if (!choices.length) return null;
  if (mine && left > 0) {
    return (
      <div style={{ background: C.soft, borderRadius: 14, padding: "10px 12px", marginBottom: 8, textAlign: "center" }}>
        <div style={{ fontWeight: 800, fontSize: 13, color: C.text }}>⏳ {t.sent} · {t.left} {Math.ceil(left / 1000)}{t.sec}</div>
        <div style={{ height: 4, background: C.border, borderRadius: 3, marginTop: 8, overflow: "hidden" }}><div style={{ width: `${(left / (OFFER_SECONDS * 1000)) * 100}%`, height: "100%", background: C.green, transition: "width .5s linear" }} /></div>
      </div>
    );
  }
  return (
    <div style={{ background: C.soft, borderRadius: 14, padding: "10px 12px", marginBottom: 8 }}>
      <div style={{ fontSize: 12, color: C.textMuted, marginBottom: 8, fontWeight: 700 }}>💬 {t.pick}</div>
      <div style={{ display: "flex", gap: 8 }}>
        {choices.map((x) => (
          <button key={x.p} onClick={() => setSel(x.v)} style={{ flex: 1, padding: "9px 4px", borderRadius: 12, border: `2px solid ${sel === x.v ? C.green : C.border}`, background: sel === x.v ? C.greenLight : C.card, color: C.text, fontFamily: "inherit", fontWeight: 900, cursor: "pointer", fontSize: 14 }}>
            {x.v}<div style={{ fontSize: 10, color: C.textMuted, fontWeight: 700 }}>+{x.v - base}</div>
          </button>
        ))}
      </div>
      <button onClick={send} disabled={busy} style={{ width: "100%", marginTop: 8, background: C.card, border: `1.5px solid ${C.green}`, borderRadius: 12, padding: 11, color: C.green, fontFamily: "inherit", fontWeight: 900, cursor: "pointer", fontSize: 14 }}>{busy ? "…" : `💬 ${t.send} ${sel} دج`}</button>
    </div>
  );
}

// ---------- شريط تنقل سفلي (الراكب) ----------
const NAV_ICO = [
  <path key="h" d="M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10" />,
  <g key="t"><path d="M7 3h10a1 1 0 0 1 1 1v17l-3-2-3 2-3-2-3 2V4a1 1 0 0 1 1-1z" /><path d="M9.5 8h5M9.5 12h5" /></g>,
  <g key="w"><rect x="3" y="6" width="18" height="13" rx="3" /><path d="M3 10h18" /><circle cx="16.5" cy="14.5" r="1.1" /></g>,
  <g key="a"><circle cx="12" cy="8" r="4" /><path d="M4 21c1-4 4-6 8-6s7 2 8 6" /></g>,
  <g key="c"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></g>,
];
export function BottomNav({ C, lang = "ar", active = 0, onTab, labels, icons }) {
  const t = tr(lang); const labs = labels || t.nav; const ics = icons || [0, 1, 2, 3];
  return (
    <div style={{ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 40, background: C.card, borderTop: `1px solid ${C.border}`, display: "flex", padding: "6px 6px calc(env(safe-area-inset-bottom,0px) + 6px)", boxShadow: "0 -6px 24px rgba(0,0,0,0.10)" }}>
      {labs.map((label, i) => (
        <button key={i} onClick={() => onTab(i)} style={{ flex: 1, background: "none", border: "none", cursor: "pointer", fontFamily: "inherit", display: "flex", flexDirection: "column", alignItems: "center", gap: 3, padding: "6px 0", color: i === active ? C.green : C.textMuted, fontWeight: i === active ? 900 : 700, fontSize: 11 }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={i === active ? 2.4 : 2} strokeLinecap="round" strokeLinejoin="round">{NAV_ICO[ics[i]]}</svg>
          {label}
          {i === active && <span style={{ width: 18, height: 3, borderRadius: 2, background: C.green, marginTop: -1 }} />}
        </button>
      ))}
    </div>
  );
}
export const NAV_H = 64; // ارتفاع الشريط (بدون safe-area)

// ---------- لوحة «حسابي» ----------
export function AccountSheet({ C, lang = "ar", uid, onClose, onLogout, onSwitchRole, langPicker }) {
  const t = tr(lang);
  return createPortal(
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 100000, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "flex-end", direction: lang === "ar" ? "rtl" : "ltr" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ width: "100%" }}>
        <DragSheet initH={Math.round(window.innerHeight * 0.7)} base={{ background: C.card, borderRadius: "26px 26px 0 0", padding: "10px 18px calc(env(safe-area-inset-bottom,0px) + 20px)", color: C.text }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
            <div style={{ fontWeight: 900, fontSize: 18 }}>{t.acct}</div>
            <button onClick={onClose} style={{ background: C.soft, border: "none", borderRadius: 12, padding: "6px 12px", color: C.text, fontFamily: "inherit", fontWeight: 700, cursor: "pointer" }}>{t.close}</button>
          </div>
          {onSwitchRole && (
            <button onClick={() => { onClose(); onSwitchRole("driver"); }} style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, background: C.soft, border: `1px solid ${C.border}`, borderRadius: 14, padding: "12px 14px", marginBottom: 12, cursor: "pointer", fontFamily: "inherit", color: C.text, textAlign: "start" }}>
              <span style={{ fontSize: 22 }}>🚖</span>
              <div style={{ flex: 1 }}><div style={{ fontWeight: 800, fontSize: 14 }}>{lang === "fr" ? "Passer au compte chauffeur" : lang === "en" ? "Switch to driver account" : "التبديل إلى حساب السائق"}</div>
                <div style={{ fontSize: 11, color: C.textMuted, marginTop: 2 }}>{lang === "fr" ? "Même compte et portefeuille" : lang === "en" ? "Same account & wallet" : "نفس الحساب ونفس المحفظة"}</div></div>
            </button>
          )}
          {langPicker}
          <SupportItems C={C} lang={lang} role="passenger" uid={uid} onDone={onClose} />
          <button onClick={onLogout} style={{ width: "100%", marginTop: 12, background: C.redLight, border: "none", borderRadius: 14, padding: 13, color: C.red, fontFamily: "inherit", fontWeight: 800, cursor: "pointer", fontSize: 14 }}>⎋ {t.logout}</button>
        </DragSheet>
      </div>
    </div>, document.body);
}

// ---------- بطاقة الدعوة + شريط الأمان ----------
const shareText = (code, txt) => `${txt} ${APP_URL}/?ref=${code}`;
export function InviteCard({ C, lang = "ar", code }) {
  const t = tr(lang);
  const [cp, setCp] = useState(false);
  if (!code) return null;
  const share = async () => {
    const text = shareText(code, lang === "ar" ? "جرّب تطبيق البراق للتاكسي في الجزائر 🚕 استعمل رمزي" : lang === "fr" ? "Essaie AL-BURAQ taxi en Algérie 🚕 avec mon code" : "Try AL-BURAQ taxi in Algeria 🚕 with my code") + " " + code;
    try { if (navigator.share) { await navigator.share({ text }); return; } } catch (e) { return; }
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener");
  };
  const copy = () => { try { navigator.clipboard?.writeText(code); setCp(true); setTimeout(() => setCp(false), 1500); } catch (e) {} };
  return (
    <div style={{ background: C.grad, borderRadius: 18, padding: "12px 14px", marginTop: 12, display: "flex", alignItems: "center", gap: 12, color: "#fff" }}>
      <div style={{ fontSize: 28 }}>🎁</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 900, fontSize: 14 }}>{t.inviteT}</div>
        <div style={{ fontSize: 11.5, opacity: 0.9, marginTop: 2 }}>{t.inviteS}</div>
        <div onClick={copy} style={{ display: "inline-block", marginTop: 6, background: "rgba(255,255,255,.2)", borderRadius: 10, padding: "3px 10px", fontWeight: 900, letterSpacing: 2, fontSize: 13, cursor: "pointer" }}>{cp ? t.copied : code}</div>
      </div>
      <button onClick={share} style={{ background: "#fff", color: "#5b3fe6", border: "none", borderRadius: 12, padding: "10px 14px", fontFamily: "inherit", fontWeight: 900, cursor: "pointer" }}>{t.share}</button>
    </div>
  );
}
export function SafetyStrip({ C, lang = "ar" }) {
  const t = tr(lang); const ico = ["✅", "🔐", "📍"];
  return (
    <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
      {t.safe.map((s, i) => <div key={i} style={{ flex: 1, background: C.soft, borderRadius: 12, padding: "8px 4px", textAlign: "center", fontSize: 11, fontWeight: 800, color: C.text }}><div style={{ fontSize: 16 }}>{ico[i]}</div>{s}</div>)}
    </div>
  );
}
export function FounderBadge({ lang = "ar", no }) {
  return <span style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "linear-gradient(135deg,#ffe08a,#f5a623)", color: "#5a3b00", borderRadius: 10, padding: "3px 9px", fontSize: 11, fontWeight: 900 }}>🏅 {tr(lang).founder}{no ? ` #${no}` : ""}</span>;
}
export function ShareRideButton({ C, lang = "ar" }) {
  const t = tr(lang);
  const go = async () => { const text = `${t.shareTxt} ${APP_URL}`; try { if (navigator.share) { await navigator.share({ text }); return; } } catch (e) { return; } window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener"); };
  return <button onClick={go} style={{ width: "100%", marginTop: 10, background: C.soft, border: `1px solid ${C.border}`, borderRadius: 14, padding: 12, color: C.text, fontFamily: "inherit", fontWeight: 800, cursor: "pointer", fontSize: 13.5 }}>{t.shareRide}</button>;
}
