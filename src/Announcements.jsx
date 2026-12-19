// إشعارات الأدمن داخل التطبيق: نص / صورة / فيديو قصير. تظهر مرة واحدة لكل مستخدم عند فتح التطبيق.
import { useState, useEffect } from "react";
import { collection, query, orderBy, limit, onSnapshot, doc, getDoc } from "firebase/firestore";
import { db } from "./firebase";
import { ytId, safeLink } from "./Ads";

const KEY = "taxidz_ann_seen";
const seenSet = () => { try { return new Set(JSON.parse(localStorage.getItem(KEY) || "[]")); } catch (e) { return new Set(); } };
const markSeen = (id) => { try { const s = [...seenSet(), id].slice(-60); localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {} };
const ms = (v) => (v?.toMillis ? v.toMillis() : v?.seconds ? v.seconds * 1000 : 0);
const OK = { ar: "حسناً", fr: "OK", en: "OK" };

export function AnnouncementGate({ uid, role, C, lang = "ar" }) {
  const [pub, setPub] = useState([]);
  const [inbox, setInbox] = useState([]);
  const [cur, setCur] = useState(null);
  const [img, setImg] = useState("");

  useEffect(() => {
    if (!uid) return;
    const u1 = onSnapshot(query(collection(db, "announcements"), orderBy("createdAt", "desc"), limit(5)), (s) => setPub(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {});
    const u2 = onSnapshot(query(collection(db, "users_inbox", uid, "msgs"), orderBy("createdAt", "desc"), limit(5)), (s) => setInbox(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {});
    return () => { u1(); u2(); };
  }, [uid]);

  useEffect(() => {
    if (cur) return;
    const seen = seenSet(), weekAgo = Date.now() - 14 * 86400000;
    const mine = (a) => !a.audience || a.audience === "all" || (a.audience === "passengers" && role === "passenger") || (a.audience === "drivers" && role === "driver");
    const next = [...inbox, ...pub.filter(mine)].filter((a) => !seen.has(a.id) && ms(a.createdAt) > weekAgo).sort((a, b) => ms(a.createdAt) - ms(b.createdAt))[0];
    if (next) setCur(next);
  }, [pub, inbox, cur, role]);

  useEffect(() => {
    setImg("");
    if (!cur?.hasImage) return;
    getDoc(doc(db, "announcement_media", cur.id)).then((s) => setImg(s.exists() ? s.data().img : "")).catch(() => {});
  }, [cur?.id]); // eslint-disable-line

  if (!cur) return null;
  const close = () => { markSeen(cur.id); setCur(null); };
  const yt = ytId(cur.videoUrl), url = safeLink(cur.videoUrl);
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.6)", zIndex: 500, display: "flex", alignItems: "center", justifyContent: "center", padding: 18, direction: lang === "ar" ? "rtl" : "ltr" }}>
      <div style={{ background: C.card, borderRadius: 22, width: "100%", maxWidth: 380, maxHeight: "90vh", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,.45)" }}>
        {img && <img src={img} alt="" style={{ width: "100%", display: "block", borderRadius: "22px 22px 0 0", maxHeight: 260, objectFit: "cover" }} />}
        {!img && (yt || url) && (yt
          ? <iframe title="v" src={`https://www.youtube-nocookie.com/embed/${yt}?autoplay=1&mute=1&playsinline=1&rel=0`} allow="autoplay; encrypted-media" style={{ width: "100%", height: 200, border: 0, display: "block", background: "#000", borderRadius: "22px 22px 0 0" }} />
          : <video src={url} muted autoPlay playsInline controls style={{ width: "100%", maxHeight: 240, display: "block", background: "#000", borderRadius: "22px 22px 0 0" }} />)}
        <div style={{ padding: "18px 20px 20px", textAlign: "center" }}>
          {cur.title && <div style={{ fontWeight: 900, fontSize: 19, color: C.text, marginBottom: 8 }}>{cur.title}</div>}
          {cur.body && <div style={{ fontSize: 14.5, color: C.textMuted, lineHeight: 1.8, whiteSpace: "pre-wrap" }}>{cur.body}</div>}
          <button onClick={close} style={{ marginTop: 16, width: "100%", background: C.dark, color: "#fff", border: "none", borderRadius: 14, padding: 14, fontWeight: 800, fontSize: 15, fontFamily: "inherit", cursor: "pointer" }}>{OK[lang] || OK.ar}</button>
        </div>
      </div>
    </div>
  );
}
