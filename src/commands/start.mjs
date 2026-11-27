import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { legacyLocalFiles, loadSession, sandboxDir } from '../config.mjs';
import { describeLab, loadLab } from '../labs.mjs';
import { createReporter, describeFlush } from '../reporter.mjs';
import { formatSheet } from '../sheet.mjs';
import { voiceAfterFlush } from '../voice.mjs';
import { showPushed } from '../messages.mjs';

const USAGE = 'usage : lab start <lab> [--no-report]';

// Démarrer un lab, c'est lire sa fiche et préparer son gabarit : l'apprenant reste sur sa branche, sur son code.
// C'est aussi le départ du lab pour le formateur (lab.started, contrat 4.11) : sans lui, le temps passé sur un lab
// n'est pas mesurable.
export async function run({ positionals: [labId], flags = {}, io }) {
  if (!labId) throw new Error(USAGE);
  const lab = await loadLab(labId);

  // L'ancien jeton ne doit pas finir dans un commit de l'apprenant.
  const legacy = legacyLocalFiles();
  if (legacy.length > 0) {
    io.err(`ancien état local : ${legacy.join(', ')}. Il n'est plus lu ni ignoré par git, ne le commite pas : mv .othila-lab/state.json .othila-lab/local/ pour garder ta progression, supprime les autres fichiers, puis npx lab join`);
    return 1;
  }

  if (lab.mine && !existsSync(lab.mine.path)) {
    mkdirSync(path.dirname(lab.mine.path), { recursive: true });
    copyFileSync(path.join(lab.dir, lab.mine.template), lab.mine.path);
    io.out(`${path.relative(process.cwd(), lab.mine.path)} créé depuis le gabarit : c'est là que tu écris ton check`);
    io.out('');
  }
  // Lab intégré : ses fichiers de travail dans le bac à sable, jamais commités ni écrasés.
  for (const name of lab.sandbox) {
    const target = path.join(sandboxDir(lab.id), name);
    if (existsSync(target)) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(lab.dir, name), target);
    io.out(`${path.relative(process.cwd(), target)} créé : c'est ton fichier pour ce lab, ouvre-le dans ton éditeur`);
    io.out('');
  }
  for (const line of formatSheet(await describeLab(lab.id))) io.out(line);

  if (flags['no-report']) return 0;
  const config = loadSession();
  const reporter = createReporter({ config });
  reporter.record('lab.started', { lab: lab.id, step: null, payload: {} });
  const flush = await reporter.flush();
  showPushed(io, config, flush.learner);
  io.out(describeFlush(flush, reporter.connected));
  // Les retours du serveur (demande d'aide vue) ; jamais de question d'avis ici.
  voiceAfterFlush(io, config, flush);
  return 0;
}
