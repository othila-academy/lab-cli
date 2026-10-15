// Un lab est un dossier de .othila-lab/labs/ : index.mjs (titre, étapes) et un module par étape.
// Le manifeste de la formation donne l'ordre et la séance ; un lab qu'il ne cite pas est un brouillon.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { formation } from './config.mjs';
import { BUILTIN_DIR, BUILTIN_IDS, BUILTIN_SEANCE, isBuiltin, reservedMessage } from './builtin.mjs';
import { parseDuration } from './duration.mjs';
import { DEFAULT_STEP_POINTS } from './points.mjs';

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const load = (file) => import(pathToFileURL(file).href);
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

// Les labs de la formation, dans l'ordre du manifeste, chacun avec le titre de sa séance.
export const listLabs = (f = formation()) => f.seances.flatMap((s) => s.labs.map((id) => ({ id, seance: s.title })));

// Les labs du catalogue : ceux fournis par lab-cli, en séance 0, puis ceux du manifeste.
// La chaîne (chainOf, catchup, replay) ne prend que ces derniers : listLabs.
export const catalogLabs = (f = formation()) => [...BUILTIN_IDS.map((id) => ({ id, seance: BUILTIN_SEANCE })), ...listLabs(f)];

// Les brouillons : un dossier de lab valide que le manifeste ne cite pas. Jamais publiés.
export function listDrafts(f = formation()) {
  if (!existsSync(f.labsDir)) return [];
  const listed = new Set(listLabs(f).map((l) => l.id));
  return readdirSync(f.labsDir)
    .filter((name) => SLUG.test(name) && !listed.has(name) && existsSync(path.join(f.labsDir, name, 'index.mjs')))
    .sort();
}

// Le check que l'apprenant écrit : template est relatif au dossier du lab, target à la racine du dépôt.
function mineOf(mine, index, root) {
  if (mine === undefined || mine === null) return null;
  if (!text(mine.template)) throw new Error(`${index} : mine.template doit nommer le gabarit, dans le dossier du lab`);
  if (!text(mine.target)) throw new Error(`${index} : mine.target doit donner un chemin relatif à la racine du dépôt`);
  const target = path.resolve(root, mine.target);
  const inside = path.relative(root, target);
  if (path.isAbsolute(mine.target) || inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) {
    throw new Error(`${index} : mine.target doit rester dans le dépôt du cours (chemin relatif à sa racine) : ${mine.target}`);
  }
  if (!/\.(mjs|js)$/.test(mine.target)) throw new Error(`${index} : mine.target doit nommer un module .mjs ou .js : ${mine.target}`);
  return { template: mine.template, target: mine.target, path: target };
}

// Les fichiers de travail d'un lab intégré, copiés par lab start dans son bac à sable.
const SANDBOX_FILE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
function sandboxOf(sandbox, index) {
  if (sandbox === undefined) return [];
  if (!Array.isArray(sandbox) || sandbox.some((name) => typeof name !== 'string' || !SANDBOX_FILE.test(name))) {
    throw new Error(`${index} : sandbox doit lister des noms de fichiers du dossier du lab`);
  }
  return sandbox;
}

// Les commandes que le rejeu joue après prepare, pour chaque état du lab : la panne à injecter au départ,
// les scripts de l'apprenant sur la solution. Elles ne servent qu'à lab replay.
const REPLAY_STATES = ['start', 'solution'];
function replayOf(raw, index) {
  const replay = { start: [], solution: [] };
  if (raw === undefined) return replay;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${index} : replay doit être un objet { start, solution }, chacun une liste de commandes`);
  }
  const unknown = Object.keys(raw).filter((key) => !REPLAY_STATES.includes(key));
  if (unknown.length > 0) throw new Error(`${index} : replay : clé inconnue ${unknown.join(', ')} (start ou solution attendus)`);
  for (const state of REPLAY_STATES) {
    const commands = raw[state] ?? [];
    if (!Array.isArray(commands) || commands.some((command) => !text(command))) {
      throw new Error(`${index} : replay.${state} doit être une liste de commandes (textes non vides)`);
    }
    replay[state] = commands.map((command) => command.trim());
  }
  return replay;
}

export async function loadLab(id, f = formation()) {
  const builtIn = isBuiltin(id);
  if (builtIn && existsSync(path.join(f.labsDir, id))) throw new Error(reservedMessage(id));
  const labPath = builtIn ? path.join(BUILTIN_DIR, id) : path.join(f.labsDir, id);
  const index = path.join(labPath, 'index.mjs');
  if (!SLUG.test(id) || !existsSync(index)) {
    const known = [...catalogLabs(f).map((l) => l.id), ...listDrafts(f)];
    throw new Error(`lab inconnu : ${id} (disponibles : ${known.join(', ') || 'aucun'}) ; npx lab update pour récupérer les nouveaux labs`);
  }
  const mod = await load(index);
  if (!mod.title || !Array.isArray(mod.steps) || mod.steps.length === 0) throw new Error(`${index} doit exporter title et steps`);
  if (mod.section !== undefined) throw new Error(`${index} : section a migré dans .othila-lab/formation.json (seances)`);
  // Champs facultatifs de la fiche du lab, affichés par lab start et lab show.
  const objectives = mod.objectives ?? [];
  if (!Array.isArray(objectives) || objectives.some((o) => typeof o !== 'string')) throw new Error(`${index} : objectives doit être une liste de phrases`);
  return {
    id,
    title: mod.title,
    steps: mod.steps,
    dir: labPath,
    builtIn,
    sandbox: builtIn ? sandboxOf(mod.sandbox, index) : [],
    mine: builtIn ? null : mineOf(mod.mine, index, f.root),
    replay: builtIn ? { start: [], solution: [] } : replayOf(mod.replay, index),
    seance: builtIn ? BUILTIN_SEANCE : listLabs(f).find((l) => l.id === id)?.seance ?? null,
    duration: text(mod.duration),
    summary: text(mod.summary),
    objectives
  };
}

export async function loadStep(lab, stepId) {
  if (!lab.steps.includes(stepId)) throw new Error(`étape inconnue : ${stepId} (étapes de ${lab.id} : ${lab.steps.join(', ')})`);
  const file = path.join(lab.dir, `${stepId}.mjs`);
  const mod = await load(file);
  const checks = Array.isArray(mod.checks) ? mod.checks : [];
  if (checks.length === 0 || checks.some((c) => !c.id || !c.label || typeof c.run !== 'function')) {
    throw new Error(`${file} : checks doit être une liste non vide de { id, label, run }`);
  }
  const hints = Array.isArray(mod.hints) ? mod.hints : [];
  if (hints.length > 3) throw new Error(`${file} : trois indices au plus (le contrat limite hint.revealed.level à 3)`);
  const instructions = typeof mod.instructions === 'string' && mod.instructions.trim() ? mod.instructions.trim() : null;
  // La question à laquelle répond l'explication soumise (lab submit), rappelée au vert et à la soumission.
  if (mod.explain !== undefined && (typeof mod.explain !== 'string' || !mod.explain.trim())) {
    throw new Error(`${file} : explain : la question de l'explication, en texte`);
  }
  const explain = mod.explain?.trim() ?? null;
  const points = mod.points ?? DEFAULT_STEP_POINTS;
  if (!Number.isInteger(points) || points < 1 || points > 1000) throw new Error(`${file} : points : entier de 1 à 1000 attendu (valeur de l'étape)`);
  return { id: stepId, title: mod.title ?? stepId, instructions, checks, hints, prediction: mod.prediction ?? null, explain, points, file };
}

// Empreinte du module d'étape, envoyée dans check.completed (contrat 4.3, stepDigest). Les fins de ligne Windows
// sont ramenées à LF avant le hachage : le même fichier, récupéré par git sur un poste Windows (autocrlf), doit
// donner la même empreinte, sinon le serveur y verrait une autre version de l'étape. Un fichier en LF garde la sienne.
export const stepDigest = (file) => createHash('sha256').update(readFileSync(file, 'utf8').replaceAll('\r\n', '\n')).digest('hex');

// La fiche d'un lab : ses champs et, pour chaque étape, sa consigne et les libellés de ses checks.
export async function describeLab(id, f = formation()) {
  const lab = await loadLab(id, f);
  const steps = [];
  for (const stepId of lab.steps) {
    const step = await loadStep(lab, stepId);
    steps.push({ id: step.id, title: step.title, instructions: step.instructions, checks: step.checks.map((c) => ({ id: c.id, label: c.label })), points: step.points });
  }
  return { ...lab, steps };
}

// Le catalogue publié comme formation ou passé à create-session : les labs intégrés en séance 0, puis ceux du manifeste, dans l'ordre.
// Un lab porte sa durée prévue en minutes quand son texte est compris ; chaque étape, son nombre d'indices.
// warnings : les labs dont le texte de durée n'a pas été compris, à dire à la publication.
export async function catalog(f = formation()) {
  const labs = [];
  const warnings = [];
  for (const { id } of catalogLabs(f)) {
    const lab = await loadLab(id, f);
    const steps = [];
    for (const stepId of lab.steps) {
      const step = await loadStep(lab, stepId);
      steps.push({ id: step.id, title: step.title, checks: step.checks.map((c) => ({ id: c.id, label: c.label })), hasPrediction: Boolean(step.prediction), points: step.points, hints: step.hints.length });
    }
    const duration = parseDuration(lab.duration);
    if (lab.duration && duration === null) {
      warnings.push(`${lab.id} : durée « ${lab.duration} » non comprise, le lab est publié sans durée prévue (exemples : 20 min, 1 h 30)`);
    }
    labs.push({ id: lab.id, title: lab.title, seance: lab.seance, ...(duration === null ? {} : { duration }), steps });
  }
  return { labs, warnings };
}
