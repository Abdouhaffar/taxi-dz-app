// أدوات رقم المحفظة (بلا اعتماد على Firebase): تطبيع + حرف تحقق (نفس خوارزمية الخادم) + تنسيق
const ALPHA = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const normNo = (raw) => String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export function validNo(raw) {
  const s = normNo(raw);
  if (s.length !== 12 || !s.startsWith("BQ")) return false;
  let t = 0;
  for (let i = 0; i < 11; i++) { const k = ALPHA.indexOf(s[i]); if (k < 0) return false; t += (k + 1) * (2 * i + 3); }
  return ALPHA[t % ALPHA.length] === s[11];
}
export const fmtNo = (n) => { const s = normNo(n); return s.length === 12 ? `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}` : s; };

// ضغط صورة إلى base64 JPEG (≤ maxLen حرفاً) — للوصولات والإشعارات
export const imgToB64 = (file, maxLen = 190000) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = (e) => {
    const im = new Image();
    im.onload = () => {
      for (const [w0, q] of [[960, 0.8], [840, 0.72], [720, 0.66], [600, 0.6], [480, 0.55]]) {
        const c = document.createElement("canvas"); let { width: w, height: h } = im; if (w > w0) { h = (h * w0) / w; w = w0; }
        c.width = w; c.height = h; c.getContext("2d").drawImage(im, 0, 0, w, h);
        const out = c.toDataURL("image/jpeg", q); if (out.length <= maxLen) return res(out);
      }
      rej(new Error("الصورة كبيرة جداً"));
    };
    im.onerror = () => rej(new Error("تعذر قراءة الصورة")); im.src = e.target.result;
  };
  r.onerror = () => rej(new Error("تعذر قراءة الصورة")); r.readAsDataURL(file);
});
