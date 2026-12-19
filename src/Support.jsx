// الدعم والمساعدة: قائمة منسدلة (☰) + أقسام قابلة للطي. لا شيء منها ظاهر في الواجهة الرئيسية.
// بيانات التواصل تُضبط من لوحة الأدمن (settings/support) — لا أرقام داخل الكود.
import { useState, useEffect } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "./firebase";

const VERSION = "v2.7";
const S = {
  ar: { menu: "القائمة", contact: "الاتصال بالإدارة", faq: "الأسئلة الشائعة", report: "الإبلاغ عن مشكلة", privacy: "سياسة الخصوصية", terms: "شروط الاستخدام", about: "عن التطبيق", none: "وسيلة التواصل لم تُضبط بعد", help: "المساعدة والدعم", close: "إغلاق", hi: "مرحباً، أحتاج مساعدة في تطبيق البراق",
        rep: "مرحباً، أريد الإبلاغ عن مشكلة في تطبيق البراق",
        faqs: [["كيف أشحن رصيد محفظتي؟", "من المحفظة اضغط «شحن الرصيد»، حوّل المبلغ عبر بريدي موب أو البنك ثم أرسل صورة الوصل للإدارة في المحادثة."], ["نسيت كود حسابي", "من شاشة الدخول اختر استرجاع الكود وسيصلك رمز تحقق على رقمك."], ["السائق لا يصل، ماذا أفعل؟", "يمكنك إلغاء الطلب وإعادته، وإن تكرر الأمر أبلغ الإدارة من هذه القائمة."], ["كيف أغيّر لغة التطبيق؟", "من أيقونة اللغة أعلى الشاشة."], ["هل التطبيق مجاني؟", "نعم، الاستخدام مجاني حالياً خلال فترة الإطلاق."]] },
  fr: { menu: "Menu", contact: "Contacter l'administration", faq: "Questions fréquentes", report: "Signaler un problème", privacy: "Politique de confidentialité", terms: "Conditions d'utilisation", about: "À propos", none: "Moyen de contact non configuré", help: "Aide et support", close: "Fermer", hi: "Bonjour, j'ai besoin d'aide sur l'application AL-BURAQ",
        rep: "Bonjour, je veux signaler un problème dans l'application AL-BURAQ",
        faqs: [["Comment recharger mon portefeuille ?", "Dans le portefeuille, appuyez sur « Recharger », payez par BaridiMob ou banque puis envoyez le reçu à l'administration."], ["J'ai oublié mon code", "Sur l'écran de connexion, choisissez la récupération du code."], ["Le chauffeur n'arrive pas", "Annulez et relancez la demande, sinon signalez-le depuis ce menu."], ["Changer la langue ?", "Via l'icône de langue en haut de l'écran."], ["L'application est-elle gratuite ?", "Oui, gratuite pendant la période de lancement."]] },
  en: { menu: "Menu", contact: "Contact admin", faq: "FAQ", report: "Report a problem", privacy: "Privacy policy", terms: "Terms of use", about: "About", none: "Contact method not set yet", help: "Help & support", close: "Close", hi: "Hello, I need help with the AL-BURAQ app",
        rep: "Hello, I want to report a problem in the AL-BURAQ app",
        faqs: [["How do I top up my wallet?", "In Wallet tap “Top up”, pay via BaridiMob or bank, then send the receipt to admin in the chat."], ["I forgot my account code", "On the login screen choose code recovery."], ["The driver isn't arriving", "Cancel and re-request; if it repeats, report it from this menu."], ["How to change language?", "Use the language icon at the top."], ["Is the app free?", "Yes, free during the launch period."]] },
};

function useSupport() {
  const [s, setS] = useState({});
  useEffect(() => onSnapshot(doc(db, "settings", "support"), (d) => setS(d.exists() ? d.data() : {}), () => {}), []);
  return s;
}
const waLink = (num, text) => { const n = String(num || "").replace(/[^\d]/g, ""); return n ? `https://wa.me/${n}?text=${encodeURIComponent(text)}` : ""; };

// ---------- قسم قابل للطي ----------
export function Collapsible({ title, icon, C, children, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 16, overflow: "hidden" }}>
      <button onClick={() => setOpen((o) => !o)} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "14px 16px", background: "transparent", border: "none", color: C.text, fontFamily: "inherit", fontWeight: 800, fontSize: 14, cursor: "pointer", textAlign: "start" }}>
        <span style={{ fontSize: 20 }}>{icon}</span>
        <span style={{ flex: 1 }}>{title}</span>
        <span style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform .2s", color: C.textMuted }}>▾</span>
      </button>
      {open && <div style={{ padding: "0 12px 12px", display: "flex", flexDirection: "column", gap: 8 }}>{children}</div>}
    </div>
  );
}

// ---------- عناصر الدعم (تُستعمل داخل القائمة وداخل صفحة الحساب) ----------
export function SupportItems({ C, lang = "ar", role = "", uid = "", onDone }) {
  const t = S[lang] || S.ar;
  const sup = useSupport();
  const [faqOpen, setFaqOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const rtl = lang === "ar";
  const meta = `\n\n(${role || "user"} · ${String(uid).slice(0, 8)} · ${VERSION})`;
  const open = (url) => { if (url) { window.open(url, "_blank", "noopener"); onDone && onDone(); } };
  const wa = waLink(sup.whatsapp, t.hi + meta);
  const rep = waLink(sup.whatsapp, t.rep + meta);
  const row = (icon, label, onClick, extra) => (
    <button key={label} onClick={onClick} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "12px 14px", background: C.soft || C.card, border: `1px solid ${C.border}`, borderRadius: 12, color: C.text, fontFamily: "inherit", fontWeight: 700, fontSize: 13.5, cursor: "pointer", textAlign: "start", direction: rtl ? "rtl" : "ltr" }}>
      <span style={{ fontSize: 18 }}>{icon}</span><span style={{ flex: 1 }}>{label}</span>{extra}
    </button>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, direction: rtl ? "rtl" : "ltr" }}>
      {row("📞", t.contact, wa ? () => open(wa) : () => alert(t.none), !wa && <span style={{ fontSize: 10, color: C.textMuted }}>—</span>)}
      {row("❓", t.faq, () => setFaqOpen((o) => !o), <span style={{ color: C.textMuted }}>{faqOpen ? "▴" : "▾"}</span>)}
      {faqOpen && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {t.faqs.map(([q, a], i) => (
            <div key={i} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: "10px 12px" }}>
              <div style={{ fontWeight: 800, fontSize: 13, color: C.text }}>{q}</div>
              <div style={{ fontSize: 12.5, color: C.textMuted, marginTop: 4, lineHeight: 1.7 }}>{a}</div>
            </div>
          ))}
        </div>
      )}
      {row("🐞", t.report, rep ? () => open(rep) : () => alert(t.none))}
      {row("🔒", t.privacy, () => open("/privacy"))}
      {row("📄", t.terms, () => open("/terms"))}
      {row("ℹ️", t.about, () => setAboutOpen((o) => !o))}
      {aboutOpen && <div style={{ fontSize: 12, color: C.textMuted, padding: "4px 8px" }}>AL-BURAQ · {VERSION}{sup.hours ? ` · ${sup.hours}` : ""}</div>}
    </div>
  );
}

// ---------- زر القائمة المنسدلة (☰) ----------
export function HelpMenu({ C, lang = "ar", role = "", uid = "", style = {} }) {
  const [open, setOpen] = useState(false);
  const t = S[lang] || S.ar;
  const rtl = lang === "ar";
  return (
    <>
      <button aria-label={t.menu} onClick={() => setOpen((o) => !o)} style={{ width: 46, height: 46, borderRadius: "50%", background: C.card, border: "none", boxShadow: "0 4px 16px rgba(0,0,0,0.18)", cursor: "pointer", fontSize: 20, color: C.text, display: "flex", alignItems: "center", justifyContent: "center", ...style }}>{open ? "✕" : "☰"}</button>
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 998, background: "rgba(0,0,0,0.25)" }} />
          <div style={{ position: "fixed", top: 70, insetInlineEnd: 16, width: "min(320px, calc(100vw - 32px))", maxHeight: "75vh", overflowY: "auto", zIndex: 999, background: C.card, borderRadius: 18, border: `1px solid ${C.border}`, boxShadow: "0 12px 40px rgba(0,0,0,0.3)", padding: 12, direction: rtl ? "rtl" : "ltr" }}>
            <div style={{ fontWeight: 900, fontSize: 15, color: C.text, padding: "4px 6px 10px" }}>🛟 {t.help}</div>
            <SupportItems C={C} lang={lang} role={role} uid={uid} onDone={() => setOpen(false)} />
          </div>
        </>
      )}
    </>
  );
}
