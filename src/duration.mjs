// La durée prévue d'un lab : son index.mjs la donne en texte (« 20 min », « 1 h 30 »), le catalogue publié la
// porte en minutes. Un texte qui n'est pas compris donne null : le lab est publié sans durée prévue.
const MINUTES = /^(\d+)\s*(?:mn|mins?|minutes?)$/;
const HOURS = /^(\d+)\s*(?:h|heures?)(?:\s*(\d{1,2})(?:\s*(?:m|mn|mins?|minutes?))?)?$/;
export const MAX_DURATION_MINUTES = 600; // borne du catalogue côté serveur

export function parseDuration(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim().toLowerCase().replace(/\s+/g, ' ');
  let minutes = null;
  const m = MINUTES.exec(value);
  const h = HOURS.exec(value);
  if (m) minutes = Number(m[1]);
  else if (h) {
    const rest = h[2] === undefined ? 0 : Number(h[2]);
    if (rest >= 60) return null;
    minutes = Number(h[1]) * 60 + rest;
  }
  return minutes !== null && minutes >= 1 && minutes <= MAX_DURATION_MINUTES ? minutes : null;
}
