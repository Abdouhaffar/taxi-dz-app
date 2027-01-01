// Drop-in replacement for httpsCallable: same API, but error messages come back in the user's language.
import { httpsCallable as hc } from "firebase/functions";
import { trErr } from "./ErrTr";
export { getFunctions } from "firebase/functions";
export const httpsCallable = (...a) => {
  const f = hc(...a);
  const g = (...args) => f(...args).catch((e) => {
    try { if (e && typeof e.message === "string") e.message = trErr(e.message); } catch (x) {}
    throw e;
  });
  return Object.assign(g, f);
};
