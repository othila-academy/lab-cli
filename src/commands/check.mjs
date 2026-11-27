import { NO_SERVER, formation, graphqlUrl, loadSession, loadState, saveState, serverScript } from '../config.mjs';
import { componentRunner } from '../component/runner.mjs';
import { formatResults, runChecks } from '../checks.mjs';
import { describe } from '../git.mjs';
import { gql, unreachableMessage, waitForServer } from '../graphql.mjs';
import { loadLab, loadStep, stepDigest } from '../labs.mjs';
import { applyCheck, pointsFor } from '../points.mjs';
import { createReporter, describeFlush } from '../reporter.mjs';
import { startServer } from '../servers.mjs';
import { loadVoice, noteCheck, saveVoice, shouldSuggest, voiceAfterFlush } from '../voice.mjs';
import { showPushed } from '../messages.mjs';
import { feedbackSeries } from '../feedback-series.mjs';

const USAGE = 'usage : lab check <lab> [étape] [--url URL] [--answer RÉPONSE] [--json] [--no-report]';
const SERVER_WAIT_MS = 5000;
const SUGGESTION = 'Coincé ? `lab aide` prévient le formateur, discrètement.';

// Une réponse se compare sans casse, accents, apostrophe typographique ni espaces de trop : « il s'arrete » vaut
// « il s’arrête ». La réponse retenue est alors le choix lui-même, tel qu'écrit dans l'étape.
const plain = (text) => String(text).normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘`´]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
export const matchChoice = (answer, choices) => choices.find((choice) => plain(choice) === plain(answer)) ?? null;

// La question est toujours affichée, même avec --answer (sauf en --json, fait pour une machine) : on prédit en
// connaissant la question. Au terminal, une réponse hors des choix est redemandée ; avec --answer, elle est refusée.
async function askPrediction(io, prediction, answerFlag, quiet) {
  const choices = prediction.choices ?? [];
  const say = quiet ? () => {} : (line) => io.out(line);
  say(`\nAvant de lancer : ${prediction.question}`);
  if (choices.length) say(`  choix : ${choices.join(' · ')}`);
  const pick = (raw) => (choices.length ? matchChoice(raw, choices) : String(raw).trim() || null);
  const missing = 'une prédiction est attendue avant de lancer les checks';
  if (answerFlag !== undefined) {
    const raw = String(answerFlag).trim();
    say(`ta prédiction : ${raw}`);
    if (!raw) throw new Error(missing);
    const answer = pick(raw);
    if (!answer) throw new Error(`${raw} n'est pas l'un des choix : ${choices.join(' · ')}`);
    return answer;
  }
  for (;;) {
    const raw = String(await io.question('ta prédiction :')).trim();
    if (!raw) throw new Error(missing);
    const answer = pick(raw);
    if (answer) return answer;
    io.out(`  réponds par l'un des choix : ${choices.join(' · ')}`);
  }
}

// Le serveur ne répond pas (code 2), ou répond par une erreur : c'est alors au code de l'apprenant de changer (code 1).
const unreachable = (url, error) => ({
  passed: [],
  failed: [
    error?.status
      ? { id: 'server-error', label: 'le serveur du fil rouge répond', message: error.message }
      : { id: 'server-unreachable', label: 'le serveur du fil rouge répond', message: unreachableMessage(url) }
  ],
  durationMs: 0
});

export async function run({ positionals: [labId, stepId], flags, io }) {
  if (!labId) throw new Error(USAGE);
  const f = formation();
  const lab = await loadLab(labId, f);
  const stepIds = stepId ? [stepId] : lab.steps;
  const config = loadSession();
  const reporter = createReporter({ config, enabled: !flags['no-report'] });
  // Sans serveur déclaré (formation front), ou pour un lab fourni par lab-cli, rien n'est attendu et gql le dit.
  const hasServer = !lab.builtIn && serverScript() !== null;
  const url = hasServer ? graphqlUrl(flags.url) : null;
  const query = hasServer ? (q, options) => gql(url, q, options) : async () => { throw new Error(NO_SERVER); };
  const state = loadState();
  const results = [];
  let exit = 0;
  // La voix de l'apprenant : dans une session, et jamais pour une sortie faite pour une machine.
  const voice = config && !flags.json ? loadVoice(config.session) : null;
  let suggest = false;
  let firstFailed = null;
  let lastRun = null;

  for (const id of stepIds) {
    const step = await loadStep(lab, id);
    const key = `${lab.id}/${step.id}`;

    // Prédire avant d'exécuter : une fois par étape, puis on compare à l'observation.
    // Une sortie --json est faite pour une machine (rejeu) : aucune question au terminal,
    // la prédiction n'est prise en compte que si --answer la fournit.
    const askable = flags.answer !== undefined || !flags.json;
    if (step.prediction && !state.predictions[key] && askable) {
      const answer = await askPrediction(io, step.prediction, flags.answer, Boolean(flags.json));
      const correct = step.prediction.expected === undefined ? null : answer === String(step.prediction.expected);
      state.predictions[key] = { answer, correct };
      saveState(state);
      reporter.record('prediction.submitted', { lab: lab.id, step: step.id, payload: { promptId: step.prediction.promptId, answer, correct } });
    }

    let outcome = null;
    if (hasServer) {
      try {
        await waitForServer(url, SERVER_WAIT_MS);
      } catch (error) {
        outcome = unreachable(url, error);
      }
    }
    if (!outcome) {
      const components = lab.builtIn ? null : componentRunner({ f, lab, step, graphqlUrl: url });
      outcome = await runChecks(step.checks, { url, gql: query, state: {}, lab, step, io, startServer, runChecks, components });
    }

    reporter.record('check.completed', {
      lab: lab.id,
      step: step.id,
      payload: { durationMs: outcome.durationMs, passed: outcome.passed, failed: outcome.failed, courseRef: describe().slice(0, 100), stepDigest: stepDigest(step.file) }
    });

    const down = outcome.failed.some((f) => f.id === 'server-unreachable');
    // Serveur arrêté ou en erreur : une panne de tout le serveur, pas un résultat de l'étape. Elle ne rouvre
    // pas l'étape et arrête la boucle ; seul le code de sortie les distingue (2 : arrêté, 1 : en erreur).
    const fault = down || outcome.failed.some((f) => f.id === 'server-error');
    // green suit chaque check envoyé, panne comprise : le serveur le compte comme un échec,
    // et une soumission qui suit n'acquiert rien, ni ici ni là-bas (points/regle.md).
    const { green } = applyCheck({}, !fault && outcome.failed.length === 0);
    if (fault && state.steps[key]) {
      state.steps[key] = { ...state.steps[key], green };
      saveState(state);
    }
    if (!fault) {
      // Dernier résultat de l'étape, pour lab progress ; un nouveau check rouvre une étape soumise.
      state.steps[key] = {
        state: outcome.failed.length === 0 ? 'vert' : 'en-echec',
        passed: outcome.passed.length,
        total: step.checks.length,
        runs: (state.steps[key]?.runs ?? 0) + 1,
        submitted: false,
        green,
        // Les points acquis restent : un nouveau check en échec ne les reprend pas (points/regle.md).
        ...(state.steps[key]?.points !== undefined ? { points: state.steps[key].points } : {})
      };
      saveState(state);
    }
    if (voice && !fault) {
      lastRun = { lab: lab.id, step: step.id };
      // Seule l'étape touchée compte : la première en échec du lancement. lab check <lab> lance aussi les étapes
      // pas encore commencées ; les compter ferait revenir la suggestion à chaque check, une étape après l'autre.
      if (outcome.failed.length > 0 && !firstFailed) {
        firstFailed = lastRun;
        const streak = noteCheck(voice, key, outcome.passed.length);
        // Une seule suggestion par étape, jamais tant qu'une demande est ouverte.
        if (shouldSuggest(voice, key, { streak, hintsRevealed: state.hints[key] ?? 0, hintsTotal: step.hints.length })) {
          voice.suggested[key] = true;
          suggest = true;
        }
      }
    }
    if (down) exit = 2;
    else if (outcome.failed.length > 0 && exit === 0) exit = 1;

    results.push({
      lab: lab.id, step: step.id, passed: outcome.passed, failed: outcome.failed, durationMs: outcome.durationMs,
      checks: step.checks.map((c) => ({ id: c.id, passesOnStart: Boolean(c.passesOnStart) })),
      prediction: state.predictions[key] ?? null
    });

    if (!flags.json) {
      io.out(`\n${lab.title} › ${step.title}`);
      for (const line of formatResults(outcome, step.checks)) io.out(line);
      const prediction = step.prediction && state.predictions[key];
      if (prediction) {
        const verdict = prediction.correct === null ? '' : prediction.correct ? ' · juste' : ` · attendu ${step.prediction.expected}`;
        io.out(`  prédiction : ${prediction.answer}${verdict}`);
      }
      if (!fault && outcome.failed.length === 0) {
        const acquired = state.steps[key]?.points !== undefined;
        io.out(acquired
          ? `  Étape validée. Explique en deux phrases : npx lab submit ${lab.id} ${step.id}`
          : `  Étape validée. Explique en deux phrases pour acquérir ${pointsFor(step.points, state.hints[key] ?? 0)} points : npx lab submit ${lab.id} ${step.id}`);
        if (step.explain) io.out(`  Question : ${step.explain}`);
      }
    }
    if (fault) break;
  }

  if (voice) {
    // L'étape touchée : la première en échec du lancement (lab check <lab> les lance toutes), sinon la dernière.
    if (firstFailed ?? lastRun) voice.lastStep = firstFailed ?? lastRun;
    saveVoice(config.session, voice);
  }
  const flush = await reporter.flush();
  // Les messages du formateur : après le résultat, avant la ligne d'état de l'envoi. Jamais dans une sortie JSON.
  if (!flags.json) showPushed(io, config, flush.learner);
  if (flags.json) io.out(JSON.stringify({ results, flush }));
  else if (!flags['no-report']) io.out(describeFlush(flush, reporter.connected));
  if (suggest) io.out(SUGGESTION);
  if (!flags.json) voiceAfterFlush(io, config, flush);
  await feedbackSeries(io, config, flush.learner, { flags });
  return exit;
}
