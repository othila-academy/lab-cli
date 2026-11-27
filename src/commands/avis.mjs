import { formation, loadSession, loadState } from '../config.mjs';
import { askFeedback, sendFeedback } from '../feedback.mjs';
import { catalogLabs, loadLab } from '../labs.mjs';
import { applyLearner, fetchLearner, lastTouched, loadVoice, saveVoice, voiceAfterFlush } from '../voice.mjs';
import { showPushed } from '../messages.mjs';
import { feedbackSeries } from '../feedback-series.mjs';

// Les clés lab/étape du catalogue, dans l'ordre, pour retrouver la dernière étape touchée.
async function catalogKeys(f) {
  const keys = [];
  for (const { id } of catalogLabs(f)) {
    try {
      for (const step of (await loadLab(id, f)).steps) keys.push(`${id}/${step}`);
    } catch {
      // lab illisible : ignoré
    }
  }
  return keys;
}

// lab avis [lab] : noter un lab à tout moment, fini ou non.
export async function run({ positionals: [labArg], io }) {
  const config = loadSession();
  if (!config) {
    io.err("lab avis demande une session : lance d'abord npx lab join");
    return 3;
  }
  const f = formation();
  const state = loadState();
  const voice = loadVoice(config.session);
  const labId = labArg ?? lastTouched(voice, state, await catalogKeys(f))?.lab;
  if (!labId) {
    io.err('précise le lab : lab avis <lab>');
    return 3;
  }
  const lab = await loadLab(labId, f);

  // Toujours demander au serveur : le formateur peut avoir ouvert les avis une minute plus tôt.
  // Sans réponse, le dernier état connu ; inconnu, on demande l'avis.
  const answer = await fetchLearner(config);
  if (answer.ok) {
    applyLearner(voice, answer.learner);
    saveVoice(config.session, voice);
  }
  if (voice.feedbackEnabled === false) {
    io.out('Les avis ne sont pas ouverts pour cette session.');
    return 0;
  }

  io.out(`Ton avis sur le lab « ${lab.title} » (Entrée pour passer)`);
  const traced = (step) => {
    const key = `${lab.id}/${step}`;
    return key in state.steps || key in state.hints || key in state.predictions;
  };
  if (typeof voice.rated[lab.id] === 'number') {
    io.out(`Tu as déjà noté ce lab ${voice.rated[lab.id]} sur 5. Une nouvelle note remplace l'ancienne.`);
  } else if (!lab.steps.every((step) => state.steps[`${lab.id}/${step}`]?.submitted === true || state.steps[`${lab.id}/${step}`]?.points !== undefined)) {
    // Fini : chaque étape soumise ou acquise (un check relancé rouvre la soumission sans défaire les points).
    const reached = lab.steps.findLast(traced);
    io.out(reached ? `Tu en es à l'étape ${reached}, ${lab.steps.indexOf(reached) + 1} étape(s) sur ${lab.steps.length}.` : "Tu n'as pas encore commencé ce lab.");
  }

  const feedback = await askFeedback(io);
  if (!feedback) {
    io.out('Aucun avis envoyé.');
    return 0;
  }
  const flush = await sendFeedback(io, config, lab.id, feedback);
  showPushed(io, config, flush.learner);
  voiceAfterFlush(io, config, flush);
  // Le formateur a demandé les avis : les autres labs commencés suivent, celui-ci vient d'être noté.
  if (!flush.refused) await feedbackSeries(io, config, flush.learner, { flags: {}, skip: [lab.id] });
  return flush.refused ? 1 : 0;
}
