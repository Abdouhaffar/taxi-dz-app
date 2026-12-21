// المحفظة: الرصيد + رقم المحفظة (أرقام وأحرف) + إرسال أموال بين الحسابات + سجل الحركات
// كل العمليات تمر من دوال الخادم (walletEnsure / walletLookup / walletTransfer) — العميل لا يكتب في المحفظة.
import { useState, useEffect, useRef } from "react";
import { doc, onSnapshot, collection, query, orderBy, limit } from "firebase/firestore";
import { getFunctions, httpsCallable } from "firebase/functions";
import { db } from "./firebase";
import { normNo, validNo, fmtNo, imgToB64 } from "./WalletUtil";
import WILAYAS from "./wilayas.json";

const fns = getFunctions(undefined, "europe-west1");
const call = (n) => httpsCallable(fns, n);
const uuid = () => (crypto?.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2, 12));

const TX = {
  ar: { wallet: "رصيد المحفظة", da: "دج", no: "رقم محفظتك", copy: "نسخ", copied: "تم النسخ ✓", send: "إرسال أموال", rec: "الحركات", none: "لا توجد حركات بعد",
        toNo: "رقم محفظة المستلم", name: "الاسم الكامل", nameHint: "يظهر تلقائياً بعد إدخال الرقم", amount: "المبلغ (دج)", note: "ملاحظة (اختياري)", pin: "كود حسابك للتأكيد",
        confirm: "تأكيد التحويل", cancel: "إغلاق", checking: "جارٍ التحقق...", badNo: "رقم المحفظة غير صحيح — تأكد من الأحرف والأرقام", self: "هذه محفظتك أنت",
        sending: "جارٍ الإرسال...", ok: "تم التحويل بنجاح", to: "إلى", min: "الحد الأدنى 50 دج، والأقصى 50000 دج للعملية",
        topup: "شحن من الإدارة", admin_debit: "تصحيح من الإدارة", transfer_in: "تحويل مستلَم من", transfer_out: "تحويل مُرسَل إلى", bal: "الرصيد بعد العملية", warn: "راجع الاسم جيداً قبل التأكيد — التحويل لا يمكن التراجع عنه." },
  fr: { wallet: "Solde du portefeuille", da: "DA", no: "Votre n° de portefeuille", copy: "Copier", copied: "Copié ✓", send: "Envoyer de l'argent", rec: "Mouvements", none: "Aucun mouvement",
        toNo: "N° du portefeuille destinataire", name: "Nom complet", nameHint: "S'affiche automatiquement", amount: "Montant (DA)", note: "Note (facultatif)", pin: "Votre code pour confirmer",
        confirm: "Confirmer le transfert", cancel: "Fermer", checking: "Vérification...", badNo: "Numéro invalide", self: "C'est votre portefeuille",
        sending: "Envoi...", ok: "Transfert réussi", to: "À", min: "Min 50 DA, max 50000 DA",
        topup: "Recharge par l'administration", admin_debit: "Correction administration", transfer_in: "Reçu de", transfer_out: "Envoyé à", bal: "Solde après", warn: "Vérifiez bien le nom — un transfert est irréversible." },
  en: { wallet: "Wallet balance", da: "DZD", no: "Your wallet number", copy: "Copy", copied: "Copied ✓", send: "Send money", rec: "Activity", none: "No activity yet",
        toNo: "Recipient wallet number", name: "Full name", nameHint: "Shown automatically", amount: "Amount (DZD)", note: "Note (optional)", pin: "Your account code to confirm",
        confirm: "Confirm transfer", cancel: "Close", checking: "Checking...", badNo: "Invalid wallet number", self: "That is your own wallet",
        sending: "Sending...", ok: "Transfer successful", to: "To", min: "Min 50, max 50000 per transfer",
        topup: "Top-up by admin", admin_debit: "Admin correction", transfer_in: "Received from", transfer_out: "Sent to", bal: "Balance after", warn: "Check the name carefully — transfers cannot be undone." },
};
const errMsg = (e, t) => {
  const c = String(e?.code || "").replace("functions/", "");
  if (c === "permission-denied" || c === "invalid-argument" || c === "failed-precondition" || c === "not-found" || c === "resource-exhausted") return e.message || "خطأ";
  return e?.message || "خطأ";
};

export function MoneyWallet({ uid, C, lang = "ar" }) {
  const t = TX[lang] || TX.ar;
  const rtl = lang === "ar";
  const [w, setW] = useState(null);
  const [txs, setTxs] = useState([]);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [topOpen, setTopOpen] = useState(false);
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    if (!uid) return;
    const u1 = onSnapshot(doc(db, "wallets", uid), (s) => { if (s.exists()) setW(s.data()); else call("walletEnsure")().catch(() => {}); }, () => {});
    const u2 = onSnapshot(query(collection(db, "wallets", uid, "tx"), orderBy("createdAt", "desc"), limit(30)), (s) => setTxs(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {});
    const u3 = onSnapshot(doc(db, "topup_chats", uid), (s) => setUnread(s.exists() ? (s.data().unreadUser || 0) : 0), () => {});
    return () => { u1(); u2(); u3(); };
  }, [uid]);

  const copy = () => { try { navigator.clipboard?.writeText(normNo(w?.no)); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch (e) {} };
  const label = (x) => {
    if (x.type === "transfer_in") return `${t.transfer_in} ${x.counterpartyName || ""}`;
    if (x.type === "transfer_out") return `${t.transfer_out} ${x.counterpartyName || ""}`;
    return t[x.type] || x.type;
  };
  const plus = (x) => x.type === "transfer_in" || x.type === "topup";

  return (
    <div style={{ direction: rtl ? "rtl" : "ltr" }}>
      <div style={{ margin: "0 20px 14px", background: C.brand || C.dark, borderRadius: 24, padding: 22, color: "#fff" }}>
        <div style={{ fontSize: 13, opacity: .75 }}>{t.wallet}</div>
        <div style={{ fontSize: 40, fontWeight: 900, marginTop: 2 }}>{(w?.balance || 0).toLocaleString()} <span style={{ fontSize: 16, fontWeight: 700 }}>{t.da}</span></div>
        <div style={{ marginTop: 14, background: "#ffffff1f", borderRadius: 14, padding: "10px 12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 11, opacity: .7 }}>{t.no}</div>
            <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: 2, direction: "ltr", textAlign: rtl ? "right" : "left" }}>{w?.no ? fmtNo(w.no) : "…"}</div>
          </div>
          <button onClick={copy} disabled={!w?.no} style={{ background: "#fff", color: "#1e1b4b", border: "none", borderRadius: 10, padding: "8px 12px", fontWeight: 800, cursor: "pointer", fontFamily: "inherit", fontSize: 12 }}>{copied ? t.copied : t.copy}</button>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={() => setTopOpen(true)} style={{ marginTop: 12, flex: 1, position: "relative", background: "#22c55e", color: "#fff", border: "none", borderRadius: 14, padding: 13, fontWeight: 900, fontSize: 15, cursor: "pointer", fontFamily: "inherit" }}>➕ {TP[lang]?.btn || TP.ar.btn}{unread > 0 && <span style={{ position: "absolute", top: -6, insetInlineEnd: -4, background: "#ef4444", color: "#fff", borderRadius: 99, fontSize: 11, minWidth: 20, height: 20, lineHeight: "20px", textAlign: "center" }}>{unread}</span>}</button>
        <button onClick={() => setOpen(true)} style={{ marginTop: 12, flex: 1, background: "#fff", color: "#1e1b4b", border: "none", borderRadius: 14, padding: 13, fontWeight: 900, fontSize: 15, cursor: "pointer", fontFamily: "inherit" }}>💸 {t.send}</button>
        </div>
      </div>

      <div style={{ margin: "0 20px 14px" }}>
        <div style={{ fontWeight: 800, fontSize: 15, color: C.text, marginBottom: 10 }}>{t.rec}</div>
        {txs.length === 0 && <div style={{ textAlign: "center", padding: "18px 0", color: C.textMuted, fontSize: 13 }}>{t.none}</div>}
        {txs.map((x) => (
          <div key={x.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 14, padding: "11px 14px", marginBottom: 8, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, color: C.text, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis" }}>{label(x)}</div>
              <div style={{ fontSize: 11, color: C.textMuted, marginTop: 2 }}>{x.createdAt?.toDate?.()?.toLocaleString(lang === "ar" ? "ar-DZ" : lang) || ""}{x.note ? ` · ${x.note}` : ""}</div>
            </div>
            <div style={{ textAlign: "end", flexShrink: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 900, color: plus(x) ? "#16a34a" : C.red }}>{plus(x) ? "+" : "−"}{(x.amount || 0).toLocaleString()}</div>
              <div style={{ fontSize: 10, color: C.textMuted }}>{t.bal}: {(x.balanceAfter ?? 0).toLocaleString()}</div>
            </div>
          </div>
        ))}
      </div>
      {topOpen && <TopupSheet uid={uid} C={C} lang={lang} rtl={rtl} onClose={() => setTopOpen(false)} />}
      {open && <SendSheet C={C} t={t} rtl={rtl} myNo={w?.no} onClose={() => setOpen(false)} />}
    </div>
  );
}

function SendSheet({ C, t, rtl, myNo, onClose }) {
  const [no, setNo] = useState("");
  const [look, setLook] = useState({ state: "idle", name: "", msg: "" }); // idle | checking | ok | bad
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState(null);
  const idem = useRef(uuid()); // نفس المفتاح لنفس العملية: لو انقطع الاتصال وأُعيد الضغط لا يُحوَّل المبلغ مرتين
  const seq = useRef(0);

  useEffect(() => {
    const n = normNo(no);
    setErr("");
    if (n.length < 12) { setLook({ state: "idle", name: "", msg: "" }); return; }
    if (!validNo(n)) { setLook({ state: "bad", name: "", msg: t.badNo }); return; }
    if (myNo && n === normNo(myNo)) { setLook({ state: "bad", name: "", msg: t.self }); return; }
    const my = ++seq.current;
    setLook({ state: "checking", name: "", msg: "" });
    call("walletLookup")({ no: n }).then((r) => { if (my === seq.current) setLook(r.data.self ? { state: "bad", name: "", msg: t.self } : { state: "ok", name: r.data.name, msg: "" }); })
      .catch((e) => { if (my === seq.current) setLook({ state: "bad", name: "", msg: errMsg(e, t) }); });
  }, [no]); // eslint-disable-line

  const amt = Number(amount);
  const canSend = look.state === "ok" && Number.isInteger(amt) && amt >= 50 && amt <= 50000 && pin.length >= 4 && !busy;
  const send = async () => {
    setBusy(true); setErr("");
    try {
      const r = await call("walletTransfer")({ toNo: normNo(no), amount: amt, note, pin, idem: idem.current });
      setDone(r.data);
    } catch (e) { setErr(errMsg(e, t)); }
    setBusy(false);
  };
  const inp = { width: "100%", boxSizing: "border-box", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 12, padding: "12px 14px", fontFamily: "inherit", fontSize: 15, color: C.text, outline: "none" };
  const lab = { fontSize: 12, color: C.textMuted, fontWeight: 700, margin: "10px 0 5px" };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.55)", zIndex: 400, display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: C.card, width: "100%", maxWidth: 420, borderRadius: "22px 22px 0 0", padding: "18px 18px calc(env(safe-area-inset-bottom,0px) + 18px)", maxHeight: "92vh", overflowY: "auto", direction: rtl ? "rtl" : "ltr" }}>
        {done ? (
          <div style={{ textAlign: "center", padding: "10px 0" }}>
            <div style={{ fontSize: 54 }}>✅</div>
            <div style={{ fontWeight: 900, fontSize: 18, color: C.text, margin: "6px 0" }}>{t.ok}</div>
            <div style={{ color: C.textMuted, fontSize: 14 }}>{t.to} <b style={{ color: C.text }}>{done.toName}</b></div>
            <div style={{ fontSize: 30, fontWeight: 900, color: C.text, margin: "8px 0" }}>{(done.amount || 0).toLocaleString()} {t.da}</div>
            <div style={{ color: C.textMuted, fontSize: 12 }}>{t.bal}: {(done.balance || 0).toLocaleString()} {t.da}</div>
            <button onClick={onClose} style={{ marginTop: 16, width: "100%", background: C.dark, color: "#fff", border: "none", borderRadius: 14, padding: 14, fontWeight: 800, fontFamily: "inherit", cursor: "pointer" }}>{t.cancel}</button>
          </div>
        ) : (<>
          <div style={{ fontWeight: 900, fontSize: 17, color: C.text }}>💸 {t.send}</div>

          <div style={lab}>{t.toNo}</div>
          <input value={no} onChange={(e) => setNo(e.target.value.toUpperCase())} placeholder="BQXX-XXXX-XXXX" autoCapitalize="characters" autoComplete="off" spellCheck={false} maxLength={16}
            style={{ ...inp, direction: "ltr", textAlign: "center", letterSpacing: 2, fontWeight: 800, borderColor: look.state === "ok" ? "#16a34a" : look.state === "bad" ? C.red : C.border }} />

          <div style={lab}>{t.name}</div>
          <div style={{ ...inp, background: look.state === "ok" ? "#16a34a18" : C.bg, color: look.state === "ok" ? C.text : C.textMuted, fontWeight: look.state === "ok" ? 900 : 500, minHeight: 46 }}>
            {look.state === "checking" ? t.checking : look.state === "ok" ? `✓ ${look.name}` : look.state === "bad" ? <span style={{ color: C.red }}>{look.msg}</span> : t.nameHint}
          </div>

          <div style={lab}>{t.amount}</div>
          <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" placeholder="0" style={{ ...inp, direction: "ltr", textAlign: "center", fontWeight: 900, fontSize: 20 }} />
          <div style={{ fontSize: 11, color: C.textMuted, marginTop: 4 }}>{t.min}</div>

          <div style={lab}>{t.note}</div>
          <input value={note} onChange={(e) => setNote(e.target.value.slice(0, 60))} style={inp} />

          <div style={lab}>{t.pin}</div>
          <input value={pin} onChange={(e) => setPin(e.target.value)} type="password" autoComplete="current-password" style={{ ...inp, direction: "ltr", textAlign: "center", letterSpacing: 4 }} />

          <div style={{ background: "#f59e0b22", color: C.text, borderRadius: 12, padding: "9px 12px", fontSize: 12, margin: "12px 0" }}>⚠️ {t.warn}</div>
          {err && <div style={{ background: C.redLight, color: C.red, borderRadius: 12, padding: "9px 12px", fontSize: 13, marginBottom: 10, textAlign: "center" }}>{err}</div>}
          <button onClick={send} disabled={!canSend} style={{ width: "100%", background: canSend ? C.dark : C.border, color: "#fff", border: "none", borderRadius: 14, padding: 15, fontWeight: 900, fontSize: 16, fontFamily: "inherit", cursor: canSend ? "pointer" : "default" }}>{busy ? t.sending : `✅ ${t.confirm}`}</button>
          <button onClick={onClose} style={{ width: "100%", background: "none", border: "none", color: C.textMuted, padding: 12, fontFamily: "inherit", cursor: "pointer" }}>{t.cancel}</button>
        </>)}
      </div>
    </div>
  );
}

// ---------- شحن الرصيد عبر محادثة مع الإدارة (وصل بريدي موب / بنك) ----------
const TP = {
  ar: { btn: "شحن الرصيد", title: "شحن الرصيد", how: "١) حوّل المبلغ عبر بريدي موب أو البنك إلى الحساب أدناه.\n٢) صوّر لقطة شاشة للوصل.\n٣) أرسلها هنا مع رقم محفظتك، وستشحن الإدارة حسابك.", noInfo: "ستجد بيانات الدفع من الإدارة هنا قريباً. يمكنك مراسلتهم الآن.", my: "رقم محفظتك", copy: "نسخ", ph: "اكتب رسالة…", send: "إرسال", img: "📷 صورة الوصل", empty: "ابدأ بإرسال صورة الوصل", close: "إغلاق", sending: "جارٍ الإرسال…", admin: "الإدارة", needWil: "اختر ولايتك أولاً", okBtn: "✅ وصلني الرصيد — إنهاء العملية", failBtn: "⚠️ لم يصلني الرصيد", remindBtn: "🔔 ذكّر الإدارة بإكمال الشحن", okConfirm: "سيتم مسح هذه المحادثة والوصل نهائياً من حسابك. تأكيد؟", failDone: "تم إبلاغ الإدارة، سيكملون الإجراء قريباً", doneTip: "بعد وصول الرصيد اضغط «إنهاء العملية» ليُمسح الوصل من هاتفك وحسابك.", wil: "ولايتك (تتولى شحنك إدارة ولايتك)", warn: "لا تُرسل أي رمز سري أو كود حسابك لأحد، حتى للإدارة." },
  fr: { btn: "Recharger", title: "Recharger le solde", how: "1) Payez via BaridiMob ou la banque sur le compte ci-dessous.\n2) Faites une capture du reçu.\n3) Envoyez-la ici avec votre n° de portefeuille.", noInfo: "Les coordonnées de paiement seront affichées ici. Vous pouvez écrire à l'administration.", my: "Votre n° de portefeuille", copy: "Copier", ph: "Écrire un message…", send: "Envoyer", img: "📷 Reçu", empty: "Commencez par envoyer le reçu", close: "Fermer", sending: "Envoi…", admin: "Administration", needWil: "Choisissez votre wilaya", okBtn: "✅ Solde reçu — terminer", failBtn: "⚠️ Solde non reçu", remindBtn: "🔔 Relancer l'administration", okConfirm: "Cette conversation et le reçu seront supprimés définitivement. Confirmer ?", failDone: "L'administration a été prévenue", doneTip: "Une fois le solde reçu, appuyez sur « Terminer » pour supprimer le reçu.", wil: "Votre wilaya", warn: "Ne communiquez jamais votre code secret, même à l'administration." },
  en: { btn: "Top up", title: "Top up balance", how: "1) Pay via BaridiMob or bank to the account below.\n2) Take a screenshot of the receipt.\n3) Send it here with your wallet number.", noInfo: "Payment details will appear here. You can message the admin now.", my: "Your wallet number", copy: "Copy", ph: "Type a message…", send: "Send", img: "📷 Receipt photo", empty: "Start by sending your receipt", close: "Close", sending: "Sending…", admin: "Admin", needWil: "Choose your wilaya first", okBtn: "✅ Balance received — finish", failBtn: "⚠️ Balance not received", remindBtn: "🔔 Remind admin", okConfirm: "This chat and the receipt will be permanently deleted. Confirm?", failDone: "Admin has been notified", doneTip: "Once your balance arrives, tap Finish to delete the receipt.", wil: "Your wilaya", warn: "Never share your secret code with anyone, including admins." },
};
function TopupSheet({ uid, C, lang, rtl, onClose }) {
  const t = TP[lang] || TP.ar;
  const [msgs, setMsgs] = useState([]);
  const [info, setInfo] = useState("");
  const [myNo, setMyNo] = useState("");
  const [text, setText] = useState("");
  const [img, setImg] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const [wil, setWil] = useState("");
  const fileRef = useRef(null);
  const endRef = useRef(null);
  useEffect(() => {
    const u1 = onSnapshot(query(collection(db, "topup_chats", uid, "msgs"), orderBy("createdAt", "desc"), limit(60)), (s) => {
      setMsgs(s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((m) => m.archived !== true).reverse());
      call("topupRead")().catch(() => {});
    }, () => {});
    const u2 = onSnapshot(doc(db, "settings", "topupInfo"), (s) => setInfo(s.exists() ? String(s.data().text || "") : ""), () => {});
    const u3 = onSnapshot(doc(db, "wallets", uid), (s) => setMyNo(s.exists() ? s.data().no || "" : ""), () => {});
    const u4 = onSnapshot(doc(db, "topup_chats", uid), (s) => { if (s.exists() && s.data().wilaya) setWil((x) => x || s.data().wilaya); }, () => {});
    return () => { u1(); u2(); u3(); u4(); };
  }, [uid]);
  useEffect(() => { endRef.current?.scrollIntoView?.({ block: "end" }); }, [msgs.length]);
  const pick = async (e) => {
    const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
    setErr(""); try { setImg(await imgToB64(f)); } catch (x) { setErr(x.message || "خطأ"); }
  };
  const send = async () => {
    if (busy || (!text.trim() && !img)) return;
    if (!wil) { setErr(t.needWil); return; }
    setBusy(true); setErr("");
    try { await call("topupSend")({ text: text.trim(), imageB64: img || undefined, wilaya: wil }); setText(""); setImg(""); }
    catch (x) { setErr(x.message || "تعذر الإرسال"); }
    setBusy(false);
  };
  const hasCredit = msgs.some((m) => m.from === "system");
  const hasUser = msgs.some((m) => m.from === "user");
  const [note, setNote] = useState("");
  const resolve = async (outcome) => {
    if (busy) return;
    if (outcome === "ok" && !window.confirm(t.okConfirm)) return;
    setBusy(true); setErr(""); setNote("");
    try { await call("topupResolve")({ outcome }); if (outcome === "ok") onClose(); else setNote(t.failDone); }
    catch (x) { setErr(x.message || "تعذر التنفيذ"); }
    setBusy(false);
  };
  const copy = () => { try { navigator.clipboard?.writeText(normNo(myNo)); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch (e) {} };
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,.55)", display: "flex", alignItems: "flex-end", justifyContent: "center", direction: rtl ? "rtl" : "ltr" }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: C.bg || "#fff", width: "100%", maxWidth: 520, height: "92vh", borderRadius: "22px 22px 0 0", display: "flex", flexDirection: "column", overflow: "hidden", fontFamily: "inherit" }}>
        <div style={{ padding: "14px 16px", display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: `1px solid ${C.border}` }}>
          <div style={{ fontWeight: 900, fontSize: 17, color: C.text }}>➕ {t.title}</div>
          <button onClick={onClose} style={{ border: "none", background: C.card, color: C.text, borderRadius: 10, padding: "6px 12px", cursor: "pointer", fontFamily: "inherit" }}>{t.close}</button>
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: 14 }}>
          <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 14, padding: 12, marginBottom: 10, fontSize: 13, color: C.text, whiteSpace: "pre-line", lineHeight: 1.7 }}>{t.how}</div>
          <div style={{ background: "#22c55e18", border: "1px solid #22c55e55", borderRadius: 14, padding: 12, marginBottom: 10, fontSize: 14, color: C.text, whiteSpace: "pre-line", fontWeight: 700 }}>{info || t.noInfo}</div>
          {myNo && (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, background: C.card, border: `1px solid ${C.border}`, borderRadius: 14, padding: "10px 12px", marginBottom: 10 }}>
              <div><div style={{ fontSize: 11, color: C.textMuted }}>{t.my}</div><div dir="ltr" style={{ fontWeight: 900, letterSpacing: 2, color: C.text }}>{fmtNo(myNo)}</div></div>
              <button onClick={copy} style={{ border: "none", background: C.brand || "#1e1b4b", color: "#fff", borderRadius: 10, padding: "8px 12px", fontWeight: 800, cursor: "pointer", fontFamily: "inherit", fontSize: 12 }}>{copied ? "✓" : t.copy}</button>
            </div>
          )}
          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 11, color: C.textMuted, marginBottom: 4 }}>📍 {t.wil}</div>
            <select value={wil} onChange={(e) => setWil(e.target.value)} style={{ width: "100%", border: `1px solid ${C.border}`, background: C.card, color: C.text, borderRadius: 12, padding: "10px 12px", fontSize: 14, fontFamily: "inherit" }}>
              <option value="">—</option>
              {WILAYAS.map((z) => <option key={z.c} value={z.c}>{z.c} - {z.n}</option>)}
            </select>
          </div>
          <div style={{ fontSize: 11, color: C.textMuted, marginBottom: 10 }}>🔒 {t.warn}</div>
          {msgs.length === 0 && <div style={{ textAlign: "center", color: C.textMuted, fontSize: 13, padding: 14 }}>{t.empty}</div>}
          {msgs.map((m) => {
            const mine = m.from === "user", sys = m.from === "system";
            return (
              <div key={m.id} style={{ display: "flex", justifyContent: sys ? "center" : mine ? "flex-start" : "flex-end", marginBottom: 8 }}>
                <div style={{ maxWidth: "82%", background: sys ? "#22c55e22" : mine ? (C.brand || "#1e1b4b") : C.card, color: sys ? C.text : mine ? "#fff" : C.text, border: mine ? "none" : `1px solid ${C.border}`, borderRadius: 14, padding: "8px 11px", fontSize: 14, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {!mine && !sys && <div style={{ fontSize: 10, fontWeight: 800, opacity: .7, marginBottom: 2 }}>{t.admin}</div>}
                  {m.img && <img src={m.img} alt="" style={{ width: "100%", borderRadius: 10, marginBottom: m.text ? 6 : 0, display: "block" }} />}
                  {m.text}
                  <div style={{ fontSize: 9, opacity: .6, marginTop: 3 }}>{m.createdAt?.toDate?.()?.toLocaleString(lang === "ar" ? "ar-DZ" : lang) || ""}</div>
                </div>
              </div>
            );
          })}
          <div ref={endRef} />
        </div>
        {(hasCredit || hasUser) && (
          <div style={{ padding: "8px 12px", borderTop: `1px solid ${C.border}`, display: "flex", flexDirection: "column", gap: 6 }}>
            {hasCredit ? (
              <>
                <div style={{ fontSize: 11, color: C.textMuted }}>{t.doneTip}</div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => resolve("ok")} disabled={busy} style={{ flex: 1, border: "none", background: "#22c55e", color: "#fff", borderRadius: 12, padding: "11px 8px", fontWeight: 900, fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>{t.okBtn}</button>
                  <button onClick={() => resolve("fail")} disabled={busy} style={{ flex: 1, border: "none", background: "#f59e0b", color: "#fff", borderRadius: 12, padding: "11px 8px", fontWeight: 900, fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>{t.failBtn}</button>
                </div>
              </>
            ) : (
              <button onClick={() => resolve("fail")} disabled={busy} style={{ border: `1px solid ${C.border}`, background: C.card, color: C.text, borderRadius: 12, padding: "9px 8px", fontWeight: 800, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" }}>{t.remindBtn}</button>
            )}
            {note && <div style={{ fontSize: 12, color: "#16a34a" }}>{note}</div>}
          </div>
        )}
        {img && (
          <div style={{ padding: "6px 14px", display: "flex", alignItems: "center", gap: 10, borderTop: `1px solid ${C.border}` }}>
            <img src={img} alt="" style={{ height: 54, borderRadius: 8 }} />
            <button onClick={() => setImg("")} style={{ border: "none", background: "transparent", color: C.red || "#ef4444", fontSize: 20, cursor: "pointer" }}>✕</button>
          </div>
        )}
        {err && <div style={{ padding: "6px 14px", color: C.red || "#ef4444", fontSize: 12 }}>{err}</div>}
        <div style={{ padding: 10, display: "flex", gap: 8, borderTop: `1px solid ${C.border}`, alignItems: "center" }}>
          <input ref={fileRef} type="file" accept="image/*" onChange={pick} style={{ display: "none" }} />
          <button onClick={() => fileRef.current?.click()} title={t.img} style={{ border: `1px solid ${C.border}`, background: C.card, borderRadius: 12, padding: "10px 12px", fontSize: 16, cursor: "pointer" }}>📷</button>
          <input value={text} onChange={(e) => setText(e.target.value.slice(0, 600))} onKeyDown={(e) => { if (e.key === "Enter") send(); }} placeholder={t.ph} style={{ flex: 1, border: `1px solid ${C.border}`, background: C.card, color: C.text, borderRadius: 12, padding: "11px 12px", fontSize: 14, fontFamily: "inherit", minWidth: 0 }} />
          <button onClick={send} disabled={busy || (!text.trim() && !img)} style={{ border: "none", background: "#22c55e", color: "#fff", borderRadius: 12, padding: "11px 16px", fontWeight: 900, cursor: "pointer", fontFamily: "inherit", opacity: busy || (!text.trim() && !img) ? .5 : 1 }}>{busy ? "…" : t.send}</button>
        </div>
      </div>
    </div>
  );
}
