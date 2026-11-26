import { formation, loadSession, loadState } from '../config.mjs';
import { catalogLabs, loadLab } from '../labs.mjs';
import { createReporter, describeFlush } from '../reporter.mjs';
import { applyLearner, fetchLearner, helpTarget, hhmm, lastTouched, loadVoice, saveVoice } from '../voice.mjs';

const MAX_LENGTH = 280;
const CANCEL = "  Elle n'est visible que de lui. Pour l'annuler : lab aide --annuler";

// Les labs du cours et leurs étapes, dans l'ordre du catalogue. Hors d'un dépôt de cours, ou si un lab ne se
// charge pas, la demande part quand même, sans étape : demander de l'aide ne doit jamais échouer pour ça.
async function courseSteps() {
  const labs = new Map();
  try {
    const f = formation();
    for (const { id } of catalogLabs(f)) {
      try {
        labs.set(id, (await loadLab(id, f)).steps);
      } catch {
        // lab illisible : ignoré
      }
    }
  } catch {
    // pas de dépôt de cours
  }
  return labs;
}

// lab aide [lab étape] [message] [--annuler] : prévenir le formateur, voir où en est sa demande, l'annuler.
export async function run({ positionals, flags, io }) {
  const config = loadSession();
  if (!config) {
    io.err("lab aide demande une session : lance d'abord npx lab join");
    return 3;
  }
  const voice = loadVoice(config.session);
  const reporter = createReporter({ config });

  if (flags.annuler) {
    reporter.record('help.cancelled', { payload: {} });
    const flush = await reporter.flush();
    voice.help = null;
    saveVoice(config.session, voice);
    io.out(flush.offline ? 'Annulation enregistrée : elle partira dès que le réseau reviendra.' : "Demande d'aide annulée.");
    return 0;
  }

  const labs = await courseSteps();
  const named = positionals.length >= 2 && labs.get(positionals[0])?.includes(positionals[1]);
  const message = (named ? positionals.slice(2) : positionals).join(' ').trim();
  if (message.length > MAX_LENGTH) {
    io.err(`${MAX_LENGTH} caractères au plus (${message.length} reçus)`);
    return 3;
  }

  // Relancée sans message alors qu'une demande est ouverte : on ne la double pas, on dit où elle en est.
  if (!message && !named && voice.help) {
    const asked = hhmm(voice.help.requestedAt);
    const answer = await fetchLearner(config);
    if (!answer.ok) {
      io.out(`Ta demande de ${asked} est enregistrée. Le serveur ne répond pas : son état est inconnu.`);
      return 0;
    }
    applyLearner(voice, answer.learner);
    saveVoice(config.session, voice);
    if (voice.help) {
      const help = answer.learner.help;
      io.out(help.state === 'acknowledged' ? `Le formateur a vu ta demande d'aide (${hhmm(help.acknowledgedAt)}).` : `Ta demande de ${asked} est toujours en attente.`);
      return 0;
    }
    // Le serveur l'a fermée entre-temps (étape passée au vert, ou résolue) : celle-ci est une nouvelle demande.
  }

  let target = named ? { lab: positionals[0], step: positionals[1] } : null;
  if (!target) {
    const last = lastTouched(voice, loadState(), [...labs].flatMap(([lab, steps]) => steps.map((step) => `${lab}/${step}`)));
    target = helpTarget({ last, state: loadState(), steps: last ? labs.get(last.lab) ?? [last.step] : [] });
  }
  const event = reporter.record('help.requested', { lab: target?.lab ?? null, step: target?.step ?? null, payload: message ? { text: message } : {} });
  const flush = await reporter.flush();

  if (flush.rejected > 0) {
    io.out(describeFlush(flush, true));
    io.out("ce serveur ne connaît pas encore la demande d'aide : préviens le formateur de vive voix");
    return 1;
  }
  voice.help = { requestedAt: voice.help?.requestedAt ?? event.at, lab: event.lab, step: event.step, ackShownAt: voice.help?.ackShownAt ?? null };
  const where = target ? `${target.lab} › ${target.step}${message ? ', avec ton message' : ''}.` : 'sans étape précise.';
  if (flush.offline) {
    io.out('Demande enregistrée : elle partira dès que le réseau reviendra.');
  } else {
    io.out(`✔ Demande transmise au formateur à ${hhmm(event.at)}.`);
    io.out(`  ${where}`);
  }
  io.out(CANCEL);
  const lines = applyLearner(voice, flush.learner);
  saveVoice(config.session, voice);
  for (const line of lines) io.out(line);
  return 0;
}
