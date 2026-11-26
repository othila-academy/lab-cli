// L'avis sur un lab : la question (note de 1 à 5, commentaire facultatif) et son envoi.
// Partagé par lab avis et par la question que lab submit pose en fin de lab.
import { createReporter, describeFlush } from './reporter.mjs';
import { loadVoice, saveVoice } from './voice.mjs';

const MAX_COMMENT = 1000;

// Rend { rating, comment? }, ou null si l'apprenant passe (Entrée à la note).
export async function askFeedback(io) {
  let rating;
  for (;;) {
    const raw = String(await io.question('Note de 1 à 5 :')).trim();
    if (raw === '') return null;
    if (/^[1-5]$/.test(raw)) {
      rating = Number(raw);
      break;
    }
    io.out('  une note de 1 à 5, ou Entrée pour passer');
  }
  for (;;) {
    const comment = String(await io.question('Un commentaire ? :')).trim();
    if (comment === '') return { rating };
    if (comment.length <= MAX_COMMENT) return { rating, comment };
    io.out(`  ${MAX_COMMENT} caractères au plus`);
  }
}

// Enregistre feedback.submitted, l'envoie, et retient la note donnée dans cette session.
// Rend le flush, avec refused: true si le serveur a rejeté cet avis.
export async function sendFeedback(io, config, labId, answer) {
  const reporter = createReporter({ config });
  const event = reporter.record('feedback.submitted', { lab: labId, step: null, payload: answer });
  const flush = await reporter.flush();
  const reason = flush.rejectedReasons[event.id];
  if (reason) {
    io.out(describeFlush(flush, true));
    io.out(reason === 'session_closed' ? "La session est clôturée : ton avis n'a pas été transmis." : 'ce serveur ne connaît pas encore les avis');
    return { ...flush, refused: true };
  }
  const voice = loadVoice(config.session);
  voice.rated[labId] = answer.rating;
  saveVoice(config.session, voice);
  io.out(flush.offline ? 'Avis enregistré : il partira dès que le réseau reviendra.' : "✔ Merci, c'est transmis au formateur.");
  return { ...flush, refused: false };
}
