import { formation, loadSession, loadState } from '../config.mjs';
import { catalogLabs, loadLab } from '../labs.mjs';
import { createReporter, describeFlush } from '../reporter.mjs';
import { applyLearner, fetchLearner, helpTarget, hhmm, lastTouched, loadVoice, saveVoice } from '../voice.mjs';
import { showPushed } from '../messages.mjs';
import { feedbackSeries } from '../feedback-series.mjs';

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
    const cancelled = reporter.record('help.cancelled', { payload: {} });
    const flush = await reporter.flush();
    voice.help = null;
    saveVoice(config.session, voice);
    if (flush.rejectedReasons[cancelled.id]) {
      io.out(describeFlush(flush, true));
      io.out("l'annulation n'a pas été prise en compte par le serveur");
      return 1;
    }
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

  // Sans message : si une demande est déjà ouverte, on ne la double pas, on dit où elle en est. On demande au
  // serveur, après avoir vidé la boîte d'envoi (une demande faite hors ligne y attend peut-être encore) : il
  // connaît aussi une demande faite depuis un autre poste.
  if (!message && !named) {
    const flushed = await reporter.flush();
    const answer = flushed.learner ? { ok: true, learner: flushed.learner } : await fetchLearner(config);
    if (!answer.ok && voice.help) {
      io.out(`Ta demande de ${hhmm(voice.help.requestedAt)} est enregistrée. Le serveur ne répond pas : son état est inconnu.`);
      return 0;
    }
    if (answer.ok) {
      applyLearner(voice, answer.learner);
      saveVoice(config.session, voice);
      // La réponse écrite du formateur, s'il y en a une : c'est ce que l'apprenant attend en relançant lab aide.
      const replied = showPushed(io, config, answer.learner) > 0 && (answer.learner.messages ?? []).some((m) => m?.kind === 'help-reply');
      if (voice.help) {
        const help = answer.learner.help;
        if (replied && help.state === 'acknowledged') return 0; // la réponse dit déjà qu'il l'a vue
        io.out(help.state === 'acknowledged' ? `Le formateur a vu ta demande d'aide (${hhmm(help.acknowledgedAt)}).` : `Ta demande de ${hhmm(voice.help.requestedAt)} est toujours en attente.`);
        return 0;
      }
    }
    // Aucune demande ouverte (ou le serveur l'a fermée entre-temps : étape au vert, résolue) : c'en est une nouvelle.
  }

  let target = named ? { lab: positionals[0], step: positionals[1] } : null;
  if (!target) {
    const last = lastTouched(voice, loadState(), [...labs].flatMap(([lab, steps]) => steps.map((step) => `${lab}/${step}`)));
    target = helpTarget({ last, state: loadState(), steps: last ? labs.get(last.lab) ?? [last.step] : [] });
  }
  const event = reporter.record('help.requested', { lab: target?.lab ?? null, step: target?.step ?? null, payload: message ? { text: message } : {} });
  const flush = await reporter.flush();

  // Le sort de CETTE demande : un autre évènement rejeté dans le même lot ne la concerne pas.
  const CLOSED = "La session est clôturée : ta demande n'a pas été transmise au formateur.";
  const reason = flush.rejectedReasons[event.id];
  if (reason) {
    io.out(describeFlush(flush, true));
    io.out(reason === 'session_closed' ? CLOSED : "ce serveur ne connaît pas encore la demande d'aide : préviens le formateur de vive voix");
    return 1;
  }
  // Acceptée, mais le serveur dit qu'aucune demande n'est ouverte : la session est clôturée, il l'a fermée aussitôt.
  if (!flush.offline && flush.learner && flush.learner.help === null) {
    voice.help = null;
    saveVoice(config.session, voice);
    io.out(CLOSED);
    return 1;
  }
  voice.help = { requestedAt: voice.help?.requestedAt ?? event.at, lab: event.lab, step: event.step, ackShownAt: voice.help?.ackShownAt ?? null, eventId: event.id };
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
  showPushed(io, config, flush.learner);
  await feedbackSeries(io, config, flush.learner, { flags });
  return 0;
}
