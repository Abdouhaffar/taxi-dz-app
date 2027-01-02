// Driver-UI language helper. The language is set once per render by <DriverDashboard>
// (setDL(lang)); every driver component then calls tt("arabic text") to get its text.
import { DICT, WILAYA_FR } from "./DriverDict";

const initial = () => {
  try {
    const s = localStorage.getItem("taxidz_lang");
    if (s === "ar" || s === "fr" || s === "en") return s;
    const langs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || "ar"]);
    for (const l of langs) { const c = String(l).slice(0, 2).toLowerCase(); if (c === "ar" || c === "fr" || c === "en") return c; }
  } catch (e) {}
  return "ar";
};
let LANG = initial();
// Google Maps can only be loaded once per page with ONE set of options, so the map language is fixed at startup.
export const MAPS_LANG = LANG;

export const setDL = (l) => { if (l === "ar" || l === "fr" || l === "en") LANG = l; };
export const dl = () => LANG;
export const dir = () => (LANG === "ar" ? "rtl" : "ltr");
export const arrow = () => (LANG === "ar" ? "←" : "→");

// tt("نص", a, b) — {0}, {1} are replaced by the extra arguments.
export const tt = (key, ...args) => {
  let s = key;
  if (LANG !== "ar") {
    const e = DICT[key];
    if (e && e[LANG]) s = e[LANG];
  }
  if (args.length) s = s.replace(/\{(\d+)\}/g, (m, i) => (args[i] !== undefined ? args[i] : m));
  return s;
};

// Display-only translation of stored Arabic values (colours, wilayas, months, ...).
export const dv = (v) => {
  if (LANG === "ar" || typeof v !== "string") return v;
  if (WILAYA_FR[v]) return WILAYA_FR[v];
  const e = DICT[v];
  return e && e[LANG] ? e[LANG] : v;
};
export const loc = () => (LANG === "ar" ? "ar-DZ" : LANG === "fr" ? "fr-FR" : "en-GB");
