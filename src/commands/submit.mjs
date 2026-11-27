import { formation, loadSession, loadState, saveState } from '../config.mjs';
import { applySubmit } from '../points.mjs';
import { totals } from '../totals.mjs';
import { listLabs, loadLab, loadStep } from '../labs.mjs';
import { createReporter, describeFlush } from '../reporter.mjs';
import { askFeedback, sendFeedback } from '../feedback.mjs';
import { loadVoice, saveVoice, touchStep, voiceAfterFlush } from '../voice.mjs';
import { showPushed } from '../messages.mjs';
import { feedbackSeries } from '../feedback-series.mjs';

const USAGE = 'usage : lab submit <lab> <étape> [--text EXPLICATION]';
const MAX_LENGTH = 2000;

async function readExplanation(io) {
  io.out('ton explication, en deux phrases (ligne vide pour terminer) :');
  const lines = [];
  for (;;) {
    const line = await io.question('>');
    if (line === '') break;
    lines.push(line);
  }
  return lines.join(' ');
}

export async function run({ positionals: [labId, stepId], flags, io }) {
  if (!labId || !stepId) throw new Error(USAGE);
  const lab = await loadLab(labId);
  const step = await loadStep(lab, stepId);
  if (step.explain) io.out(`Question : ${step.explain}`);
  const text = (flags.text !== undefined ? String(flags.text) : await readExplanation(io)).trim();
  if (text.length === 0) {
    io.err("l'explication est vide");
    return 3;
  }
  if (text.length > MAX_LENGTH) {
    io.err(`${MAX_LENGTH} caractères au plus (${text.length} reçus)`);
    return 3;
  }

  const config = loadSession();
  touchStep(config, lab.id, step.id);
  const reporter = createReporter({ config, enabled: !flags['no-report'] });
  reporter.record('answer.submitted', { lab: lab.id, step: step.id, payload: { text } });
  io.out(`explication enregistrée pour ${lab.id} › ${step.id}`);
  const flush = await reporter.flush();
  if (!flags['no-report']) io.out(describeFlush(flush, reporter.connected));

  const key = `${lab.id}/${step.id}`;
  const state = loadState();
  const entry = { ...(state.steps[key] ?? { state: 'aucun', passed: 0, total: step.checks.length, runs: 0 }), submitted: true };
  // Acquise à la première soumission faite au vert ; figée ensuite (points/regle.md).
  // green manque dans un state.json d'avant la 0.6.0 : on retombe sur l'état du dernier check.
  const rec = applySubmit({ green: entry.green ?? entry.state === 'vert', hintLevel: state.hints[key] ?? 0, points: entry.points }, step.points);
  const acquiring = entry.points === undefined && rec.points !== undefined;
  if (acquiring) entry.points = rec.points;
  state.steps[key] = entry;
  saveState(state);

  if (acquiring) {
    const sum = await totals(formation(), state);
    const own = sum.labs.get(lab.id);
    // Un brouillon n'est pas dans le manifeste : ni total de lab ni total de formation qui aient un sens.
    io.out(own ? `+${entry.points} points · ${lab.id} : ${own.points} / ${own.max} · formation : ${sum.points} / ${sum.max}` : `+${entry.points} points`);
  } else if (entry.points === undefined) {
    io.out(`les points s'acquièrent sur une étape verte : npx lab check ${lab.id} ${step.id}`);
  }

  // La suite : l'étape suivante du lab, ou la fin du lab.
  let applied = false; // le retour du serveur a déjà été appliqué (avant la question d'avis)
  let justAsked = []; // le lab dont l'avis vient d'être demandé : la série ne le redemande pas
  const next = lab.steps[lab.steps.indexOf(step.id) + 1];
  if (next) {
    io.out(`Étape suivante : npx lab show ${lab.id} ${next}`);
  } else if (lab.builtIn) {
    const first = listLabs(formation())[0];
    io.out('Prise en main terminée. Tes points : npx lab progress');
    io.out(first ? `Premier lab de la formation : npx lab start ${first.id}` : 'Labs de la formation : npx lab catalog');
    io.out('En salle, en fin de session : npx lab leave');
  } else {
    io.out(`Lab terminé. Commite ton travail : git add -A && git commit -m "lab ${lab.id}"`);
    io.out('Lab suivant : npx lab catalog, puis npx lab start <lab>');
    // La question d'avis, une seule fois par lab, quand la session l'a activée et qu'un humain est au clavier.
    showPushed(io, config, flush.learner);
    voiceAfterFlush(io, config, flush);
    applied = true;
    const voice = config ? loadVoice(config.session) : null;
    if (voice && io.isTTY && flags.text === undefined && !flags['no-report'] && voice.feedbackEnabled === true && voice.rated[lab.id] === undefined) {
      io.out('Ton avis sur ce lab (Entrée pour passer)');
      justAsked = [lab.id];
      const answer = await askFeedback(io);
      if (answer) voiceAfterFlush(io, config, await sendFeedback(io, config, lab.id, answer));
      else {
        voice.rated[lab.id] = 'passe';
        saveVoice(config.session, voice);
      }
    }
  }
  // Le retour du formateur vient après tout le reste de la sortie.
  // Les messages du formateur : à la fin de la sortie, après les points et la suite.
  if (!applied) {
    showPushed(io, config, flush.learner);
    voiceAfterFlush(io, config, flush);
  }
  await feedbackSeries(io, config, flush.learner, { flags, skip: justAsked });
  return 0;
}
