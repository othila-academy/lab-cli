// Les messages du formateur (contrat, sections 2 et 4.12) : ce que le serveur pousse dans learner.messages
// s'affiche une fois par poste, à la fin d'une commande, puis est attesté par un message.displayed.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { localDir } from './config.mjs';
import { createReporter } from './reporter.mjs';
import { hhmm, loadVoice, saveVoice } from './voice.mjs';

export const ORIGIN = { group: 'Message du formateur', direct: 'Message du formateur, pour toi', 'help-reply': "Réponse à ta demande d'aide" };
export const REREAD = 'Pour le relire : lab messages';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_WIDTH = 72;
const KEPT = 500; // identifiants retenus par session : bien plus qu'une formation n'en produit

// Les caractères de contrôle C0 (sauf le saut de ligne) et C1, et les séparateurs de ligne Unicode.
// Avec eux partent les marques d'écriture bidirectionnelle (un texte ne doit pas pouvoir se retourner) et les
// caractères invisibles ; le liant de largeur nulle (U+200D) reste, les émojis composés en ont besoin.
const CONTROL = new RegExp('[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200b\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]', 'g');

// Le texte vient du réseau et va au terminal : les caractères de contrôle partent (une séquence d'échappement
// perd son ESC et devient du texte inoffensif), les sauts de ligne restent, une tabulation devient une espace.
export function clean(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROL, '');
}

// Plie à la largeur : aux espaces ; un mot plus long que la ligne est coupé net. Les lignes de l'auteur sont gardées.
export function wrap(text, width) {
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ').filter(Boolean)) {
      let rest = word;
      if (line && line.length + 1 + rest.length <= width) {
        line += ` ${rest}`;
        continue;
      }
      if (line) lines.push(line);
      while (rest.length > width) {
        lines.push(rest.slice(0, width));
        rest = rest.slice(width);
      }
      line = rest;
    }
    lines.push(line);
  }
  return lines;
}

// 10:42 aujourd'hui, « hier 16:50 », sinon le jour : 05/01 09:05.
export function timeLabel(iso, now = new Date()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(date.getFullYear(), date.getMonth(), date.getDate())) / 86_400_000);
  if (days === 0) return hhmm(iso);
  if (days === 1) return `hier ${hhmm(iso)}`;
  return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')} ${hhmm(iso)}`;
}

export const messageHeader = (message, now = new Date()) => `${ORIGIN[message.kind] ?? ORIGIN.group} · ${timeLabel(message.at, now)}`;

const width = (io) => Math.max(20, Math.min(Number(io.columns ?? process.stdout.columns) || 80, MAX_WIDTH));

// Un message tel que le contrat le décrit ; tout le reste est ignoré sans bruit.
export const isMessage = (m) => m !== null && typeof m === 'object' && typeof m.id === 'string' && UUID.test(m.id) && typeof m.text === 'string' && clean(m.text).trim() !== '';

// Le bloc d'un message : une barre à gauche, l'origine et l'heure, puis le texte plié.
export function blockLines(io, message, now = new Date()) {
  return [messageHeader(message, now), ...wrap(clean(message.text), width(io) - 2)].map((line) => `┃ ${line}`.trimEnd());
}

// Retient qu'un message a été affiché sur ce poste, et l'atteste : l'accusé part avec le prochain envoi.
export function acknowledge(config, voice, reporter, messageId) {
  if (voice.shownMessages.includes(messageId)) return;
  voice.shownMessages = [...voice.shownMessages, messageId].slice(-KEPT);
  reporter.record('message.displayed', { lab: null, step: null, payload: { messageId } });
}

// Un accusé de ce message attend-il déjà dans la boîte d'envoi ?
function pendingAck(config, messageId) {
  try {
    return readFileSync(path.join(localDir(), 'outbox.jsonl'), 'utf8').includes(`"messageId":"${messageId}"`);
  } catch {
    return false;
  }
}

// Affiche les messages poussés que ce poste n'a pas encore montrés, du plus ancien au plus récent, et rend leur
// nombre. À appeler après le résultat de la commande. Ne lève jamais : un message ne fait pas échouer une commande.
export function showPushed(io, config, learner) {
  try {
    if (!config?.session || !Array.isArray(learner?.messages)) return 0;
    const voice = loadVoice(config.session);
    const valid = learner.messages.filter(isMessage);
    const fresh = valid.filter((m) => !voice.shownMessages.includes(m.id));
    const reporter = createReporter({ config });
    // Le serveur pousse encore un message que ce poste a déjà montré : son accusé s'est perdu (boîte d'envoi effacée).
    // On l'atteste à nouveau, sans le réafficher : le serveur ignore les doublons, et le compteur finit par dire vrai.
    for (const m of valid) if (voice.shownMessages.includes(m.id) && !pendingAck(config, m.id)) reporter.record('message.displayed', { lab: null, step: null, payload: { messageId: m.id } });
    if (fresh.length === 0) return 0;
    for (const message of fresh) {
      io.out('');
      for (const line of blockLines(io, message)) io.out(line);
      acknowledge(config, voice, reporter, message.id);
    }
    io.out(REREAD);
    // Une réponse à sa demande d'aide dit déjà que le formateur l'a vue : la ligne « Le formateur a vu ta demande » se tait.
    if (fresh.some((m) => m.kind === 'help-reply') && learner.help?.acknowledgedAt) {
      voice.help = { requestedAt: learner.help.requestedAt, lab: null, step: null, ...voice.help, ackShownAt: learner.help.acknowledgedAt };
    }
    saveVoice(config.session, voice);
    return fresh.length;
  } catch {
    return 0;
  }
}
