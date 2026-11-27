// La voix de l'apprenant : ce que la commande retient d'une session pour la demande d'aide et les avis.
// Tout est rangé par code de session dans voice.json : state.json survit à lab leave, et une demande
// ouverte ou une note donnée dans une session ne doit pas déteindre sur la suivante.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { localDir } from './config.mjs';
import { getJson } from './http.mjs';

const FILE = 'voice.json';
const SUGGEST_AFTER = 3; // checks d'affilée sans progrès

// feedbackEnabled : dernier réglage connu de la session (null : inconnu).
// help : la demande ouverte, { requestedAt, lab, step, ackShownAt }.
// rated : { lab: note | 'passe' } ; suggested : { 'lab/step': true } ; stagnation : { 'lab/step': { passed, streak } }.
// lastStep : la dernière étape touchée dans cette session.
// shownMessages : les identifiants des messages du formateur déjà affichés sur ce poste.
// feedbackRequest : la dernière demande d'avis du formateur traitée ici (handledAt), ou rappelée (remindedAt).
const defaults = () => ({
  feedbackEnabled: null, help: null, rated: {}, suggested: {}, stagnation: {}, lastStep: null, shownMessages: [], feedbackRequest: { handledAt: null, remindedAt: null }
});

function readAll() {
  try {
    const all = JSON.parse(readFileSync(path.join(localDir(), FILE), 'utf8'));
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

export const loadVoice = (sessionCode) => ({ ...defaults(), ...readAll()[sessionCode] });

export function saveVoice(sessionCode, voice) {
  mkdirSync(localDir(), { recursive: true });
  writeFileSync(path.join(localDir(), FILE), `${JSON.stringify({ ...readAll(), [sessionCode]: voice }, null, 2)}\n`);
}

// 14:32, à l'heure du poste.
export function hhmm(iso) {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// Note la dernière étape touchée dans la session ; sans session, rien.
export function touchStep(config, lab, step) {
  if (!config) return;
  const voice = loadVoice(config.session);
  voice.lastStep = { lab, step };
  saveVoice(config.session, voice);
}

// Compte les checks d'affilée d'une étape dont le nombre de checks passés n'augmente pas, le premier compris.
export function noteCheck(voice, key, passed) {
  const previous = voice.stagnation[key];
  const streak = previous && passed <= previous.passed ? previous.streak + 1 : 1;
  voice.stagnation[key] = { passed, streak };
  return streak;
}

// Proposer lab aide : au troisième check sans progrès, ou quand tous les indices sont révélés ;
// une fois par étape, jamais tant qu'une demande est ouverte.
export function shouldSuggest(voice, key, { streak, hintsRevealed, hintsTotal }) {
  if (voice.suggested[key] || voice.help !== null) return false;
  return streak >= SUGGEST_AFTER || (hintsTotal > 0 && hintsRevealed >= hintsTotal);
}

// L'étape sur laquelle porte une demande d'aide : la dernière touchée, ou la suivante du lab si celle-là
// est déjà verte ou soumise (c'est là que l'apprenant bute) ; lab fini, la dernière touchée.
export function helpTarget({ last, state, steps }) {
  if (!last) return null;
  const entry = state.steps[`${last.lab}/${last.step}`];
  const done = entry?.state === 'vert' || entry?.submitted === true;
  const next = steps[steps.indexOf(last.step) + 1];
  return done && next ? { lab: last.lab, step: next } : { lab: last.lab, step: last.step };
}

// La dernière étape touchée : celle que la session a notée, sinon la plus avancée du catalogue qui a une
// trace dans l'état local (travail fait avant la 0.14.0, ou avant de rejoindre).
export function lastTouched(voice, state, catalogKeys) {
  if (voice.lastStep) return voice.lastStep;
  const touched = catalogKeys.filter((key) => key in state.steps || key in state.hints || key in state.predictions);
  if (touched.length === 0) return null;
  const [lab, step] = touched[touched.length - 1].split('/');
  return { lab, step };
}

// Applique le retour du serveur (contrat, section 2) à l'état local et rend les lignes à afficher.
export function applyLearner(voice, learner) {
  if (!learner) return [];
  if (typeof learner.feedbackEnabled === 'boolean') voice.feedbackEnabled = learner.feedbackEnabled;
  // Les labs déjà notés, d'où que vienne la note (ce poste, un autre, la page) : le serveur fait foi, la commande ne
  // redemande pas ce qui a été fait ailleurs.
  if (learner.rated && typeof learner.rated === 'object' && !Array.isArray(learner.rated)) {
    for (const [lab, rating] of Object.entries(learner.rated)) if (Number.isInteger(rating) && rating >= 1 && rating <= 5) voice.rated[lab] = rating;
  }
  if (learner.help === null) {
    voice.help = null;
    return [];
  }
  const help = learner.help;
  // Une demande que le serveur connaît et pas ce poste (demande faite depuis un autre poste, ou état local perdu) :
  // on l'adopte, pour ne pas la doubler ni proposer lab aide par-dessus.
  if (!voice.help && help?.requestedAt) voice.help = { requestedAt: help.requestedAt, lab: null, step: null, ackShownAt: null };
  if (voice.help && help?.state === 'acknowledged' && help.acknowledgedAt && voice.help.ackShownAt !== help.acknowledgedAt) {
    voice.help.ackShownAt = help.acknowledgedAt;
    return [`● Le formateur a vu ta demande d'aide (${hhmm(help.acknowledgedAt)}).`];
  }
  return [];
}

// Le retour du serveur à la demande, pour une commande qui n'a rien à envoyer (lab aide relancé, lab avis).
export async function fetchLearner(config, { timeoutMs = 3000 } = {}) {
  try {
    const res = await getJson(`${config.endpoint}/api/me`, { headers: { authorization: `Bearer ${config.token}` }, timeoutMs });
    return res.status === 200 && res.json?.learner ? { ok: true, learner: res.json.learner } : { ok: false };
  } catch {
    return { ok: false };
  }
}

// En fin de commande, quand la réponse du serveur est là : le retour s'affiche après tout le reste.
export function voiceAfterFlush(io, config, flush) {
  if (!config || !flush) return;
  const voice = loadVoice(config.session);
  // Une demande faite hors ligne, puis rejetée à l'envoi (serveur ancien, session clôturée) : elle n'existe pas
  // côté serveur, on ne la garde pas ouverte ici.
  const refused = voice.help?.eventId !== undefined && flush.rejectedReasons?.[voice.help.eventId] !== undefined;
  if (!refused && !flush.learner) return;
  if (refused) voice.help = null;
  const lines = applyLearner(voice, flush.learner);
  saveVoice(config.session, voice);
  for (const line of lines) io.out(line);
}
