import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { main } from '../cli.mjs';
import { makeCourse } from '../test-helpers/course.mjs';
import { commitAll, gitIn } from '../test-helpers/git.mjs';
import { captureIo } from '../test-helpers/io.mjs';

let course;
let kept = [];
let originalCwd;
before(() => { originalCwd = process.cwd(); });
after(() => process.chdir(originalCwd));
afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of kept) rmSync(dir, { recursive: true, force: true });
  kept = [];
  course?.cleanup();
  course = null;
});

// Le check lit etat.txt, que seule la préparation écrit : une copie d'answer.txt, comme une base reconstruite depuis le code.
const STEP = `import { readFileSync } from 'node:fs';
export const checks = [{ id: 'etat', label: 'etat.txt vaut 42', run: async () => {
  let value;
  try { value = readFileSync('etat.txt', 'utf8').trim(); } catch { throw new Error("etat.txt absent : la préparation n'a pas tourné"); }
  if (value !== '42') throw new Error('etat.txt vaut ' + value);
} }];
`;

// Des commandes portables : node, sur tous les systèmes.
const SCRIPTS = {
  'prepare.mjs': "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync('etat.txt', readFileSync('answer.txt', 'utf8'));\nappendFileSync('trace.txt', 'prepare\\n');\n",
  'step.mjs': "import { appendFileSync } from 'node:fs';\nappendFileSync('trace.txt', process.argv[2] + '\\n');\n",
  'fail.mjs': "console.error('rebuild en échec |\\nbase introuvable');\nprocess.exit(3);\n"
};

// Un cours sans serveur : base (answer 0) puis solution/a (answer 42) sur main ; manifest et index complètent le lab.
function setup({ manifest = {}, index = '' } = {}) {
  course = makeCourse({
    labs: { a: { 'index.mjs': `export const title = 'A';\nexport const steps = ['s'];\n${index}`, 's.mjs': STEP } },
    manifest
  });
  const file = (name, content) => writeFileSync(path.join(course.root, name), content);
  file('package.json', JSON.stringify({ name: 'cours-test', version: '1.0.0', private: true }));
  file('package-lock.json', JSON.stringify({ name: 'cours-test', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'cours-test', version: '1.0.0' } } }));
  file('.gitignore', 'node_modules/\netat.txt\ntrace.txt\n');
  writeFileSync(path.join(course.home, '.gitignore'), 'local/\n');
  for (const [name, content] of Object.entries(SCRIPTS)) file(name, content);
  file('answer.txt', '0');
  const git = gitIn(course.root);
  git('init', '-q', '-b', 'main');
  commitAll(course.root, 'starter');
  git('tag', 'base');
  file('answer.txt', '42');
  commitAll(course.root, 'solution a');
  git('tag', 'solution/a');
  process.chdir(course.root);
  return git;
}

const replay = async (...args) => {
  const io = captureIo();
  const code = await main(['replay', ...args], io);
  return { code, out: io.lines.join('\n'), err: io.errors.join('\n') };
};

test('prepare : joué dans chaque worktree avant les checks, rejeu conforme', async () => {
  setup({ manifest: { prepare: 'node prepare.mjs' } });
  const { code, out } = await replay();
  assert.equal(code, 0, out);
  assert.match(out, /\[rejeu\] a · start · prepare : node prepare\.mjs/);
  assert.match(out, /\[rejeu\] a · solution · prepare : node prepare\.mjs/);
  assert.match(out, /\| a \| start \| s \| 0 \| 1 \| aucune \|/);
  assert.match(out, /\| a \| solution \| s \| 1 \| 0 \| aucune \|/);
});

test('sans prepare ni replay : rien n’est lancé, le check ne voit pas l’état', async () => {
  setup();
  const { code, out } = await replay();
  assert.equal(code, 1);
  assert.doesNotMatch(out, /· (prepare|replay) :/);
  assert.match(out, /a\/s\/etat : échoue sur solution, attendu passe/);
});

test('replay : les commandes de chaque état suivent prepare, dans l’ordre', async () => {
  const git = setup({
    manifest: { prepare: 'node prepare.mjs' },
    index: "export const replay = { start: ['node step.mjs depart-1'], solution: ['node step.mjs sol-1', 'node step.mjs sol-2'] };\n"
  });
  const { code, out } = await replay('--keep');
  assert.equal(code, 0, out);
  const dirs = Object.fromEntries([...out.matchAll(/\[rejeu\] a · (start|solution) · worktree (\S+) sur/g)].map((m) => [m[1], m[2]]));
  kept = Object.values(dirs).map((dir) => path.dirname(dir));
  assert.equal(readFileSync(path.join(dirs.start, 'trace.txt'), 'utf8'), 'prepare\ndepart-1\n');
  assert.equal(readFileSync(path.join(dirs.solution, 'trace.txt'), 'utf8'), 'prepare\nsol-1\nsol-2\n');
  for (const dir of Object.values(dirs)) git('worktree', 'remove', '--force', dir);
});

test('prepare en échec : anomalie nommée, sortie citée sur une ligne, checks non joués, worktrees supprimés', async () => {
  const git = setup({ manifest: { prepare: 'node fail.mjs' } });
  const { code, out } = await replay();
  assert.equal(code, 1);
  assert.match(out, /^\| a \| start \| — \| 0 \| 0 \| a\/start\/prepare : « node fail\.mjs » a échoué \(code 3 : rebuild en échec ¦ ⏎ base introuvable\) \|$/m);
  assert.match(out, /a\/solution\/prepare : « node fail\.mjs » a échoué/);
  assert.match(out, /rejeu : des écarts à corriger/);
  assert.equal(git('worktree', 'list').split('\n').length, 1);
});

test('une commande de replay en échec arrête les suivantes', async () => {
  setup({
    manifest: { prepare: 'node prepare.mjs' },
    index: "export const replay = { solution: ['node fail.mjs', 'node step.mjs jamais'] };\n"
  });
  const { code, out } = await replay();
  assert.equal(code, 1);
  assert.match(out, /a\/solution\/replay : « node fail\.mjs » a échoué \(code 3/);
  assert.doesNotMatch(out, /replay : node step\.mjs jamais/);
  assert.match(out, /\| a \| start \| s \| 0 \| 1 \| aucune \|/);
});

test('une commande qui contient | garde une seule ligne de tableau par état', async () => {
  setup({ manifest: { prepare: 'node step.mjs x | node fail.mjs' } });
  const { code, out } = await replay();
  assert.equal(code, 1);
  const row = out.split('\n').find((line) => line.startsWith('| a | start |'));
  assert.match(row, /« node step\.mjs x ¦ node fail\.mjs » a échoué \(code 3/);
  assert.equal(row.split('|').length - 1, 7, row);
});

test('replay mal formé : refusé avant tout worktree, avec le chemin du lab dans le cours', async () => {
  const git = setup({ manifest: { prepare: 'node prepare.mjs' }, index: 'export const replay = { depart: [] };\n' });
  const { code, out, err } = await replay();
  assert.equal(code, 3);
  assert.match(err, /othila-cours-[^/\\]+[/\\]\.othila-lab[/\\]labs[/\\]a[/\\]index\.mjs : replay : clé inconnue depart/);
  assert.doesNotMatch(err, /othila-rejeu-/);
  assert.doesNotMatch(out, /worktree/);
  assert.equal(git('worktree', 'list').split('\n').length, 1);
});
