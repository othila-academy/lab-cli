// La série d'avis (contrat, section 2 : learner.feedbackRequestedAt). Quand le formateur demande les avis, la
// commande propose, une fois par demande et à la fin de sa sortie, de noter les labs commencés et pas encore notés.
import { formation, loadState } from './config.mjs';
import { askFeedback, sendFeedback } from './feedback.mjs';
import { catalogLabs, loadLab } from './labs.mjs';
import { loadVoice, saveVoice } from './voice.mjs';

export const REMINDER = 'Le formateur demande ton avis : lance lab avis quand tu veux.';

// Les labs à noter : ceux du catalogue, dans l'ordre, où l'apprenant a laissé une trace et qu'il n'a pas notés.
// Un lab « passé » à la fin d'un lab n'est pas noté : il est reproposé.
async function toRate(voice, skip) {
  const f = formation();
  const state = loadState();
  const traced = (key) => key in state.steps || key in state.hints || key in state.predictions;
  const labs = [];
  for (const { id } of catalogLabs(f)) {
    if (skip.includes(id) || typeof voice.rated[id] === 'number') continue;
    let lab;
    try {
      lab = await loadLab(id, f);
    } catch {
      continue; // lab illisible : ignoré
    }
    if (!lab.steps.some((step) => traced(`${id}/${step}`))) continue;
    const finished = lab.steps.every((step) => state.steps[`${id}/${step}`]?.submitted === true || state.steps[`${id}/${step}`]?.points !== undefined);
    const reached = lab.steps.findLast((step) => traced(`${id}/${step}`));
    labs.push({ id, title: lab.title, where: finished ? "tu l'as fini" : `tu en es à l'étape ${reached}` });
  }
  return labs;
}

// À appeler en dernier, par les commandes qui parlent au serveur (jamais lab start). skip : un lab dont l'avis vient
// d'être demandé par la commande elle-même. Ne lève jamais : un avis ne fait pas échouer une commande.
export async function feedbackSeries(io, config, learner, { flags = {}, skip = [] } = {}) {
  try {
    const requestedAt = learner?.feedbackRequestedAt;
    if (!config?.session || typeof requestedAt !== 'string' || learner.feedbackEnabled === false || flags.json) return;
    const voice = loadVoice(config.session);
    const request = voice.feedbackRequest ?? { handledAt: null, remindedAt: null };
    if (request.handledAt === requestedAt) return;
    const interactive = io.isTTY && flags.text === undefined && !flags['no-report'];
    // Rappel déjà fait, toujours personne au clavier : rien à dire, inutile de relire le catalogue.
    if (!interactive && request.remindedAt === requestedAt) return;
    const labs = await toRate(voice, skip);
    if (labs.length === 0) {
      // Rien à noter : la demande est traitée, sans un mot.
      voice.feedbackRequest = { ...request, handledAt: requestedAt };
      saveVoice(config.session, voice);
      return;
    }
    // Sans personne au clavier (script, --text) : un rappel, une fois ; la série viendra à la prochaine commande interactive.
    if (!interactive) {
      io.out(REMINDER);
      voice.feedbackRequest = { ...request, remindedAt: requestedAt };
      saveVoice(config.session, voice);
      return;
    }
    io.out('');
    io.out(`┃ Le formateur demande ton avis sur ${labs.length} lab${labs.length > 1 ? 's' : ''} (Entrée pour passer)`);
    // Traitée dès que la série s'affiche, qu'elle soit menée au bout, abandonnée ou interrompue.
    voice.feedbackRequest = { ...request, handledAt: requestedAt };
    saveVoice(config.session, voice);
    let passed = 0;
    for (const lab of labs) {
      io.out(`${lab.title} · ${lab.where}`);
      const answer = await askFeedback(io);
      if (!answer) {
        passed += 1;
        if (passed === 2) return; // deux Entrée de suite : on arrête là
        continue;
      }
      passed = 0;
      if ((await sendFeedback(io, config, lab.id, answer)).refused) return;
    }
  } catch {
    // lecture interrompue, cours illisible : la commande a déjà rendu son résultat
  }
}
