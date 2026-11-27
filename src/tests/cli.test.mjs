import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../cli.mjs';
import { makeCourse } from '../test-helpers/course.mjs';
import { captureIo } from '../test-helpers/io.mjs';

test('sans commande : usage et code 3 ; commande inconnue : code 3', async () => {
  const io = captureIo();
  assert.equal(await main([], io), 3);
  assert.match(io.lines.join('\n'), /lab join/);
  const io2 = captureIo();
  assert.equal(await main(['frobnicate'], io2), 3);
  assert.match(io2.errors.join('\n'), /commande inconnue/);
});

test("--help affiche l'usage et sort en 0", async () => {
  const io = captureIo();
  assert.equal(await main(['--help'], io), 0);
  assert.match(io.lines.join('\n'), /lab check/);
});

test('--help : le parcours de la chaîne de labs, dans l’ordre où l’apprenant le vit', async () => {
  const io = captureIo();
  assert.equal(await main(['--help'], io), 0);
  const help = io.lines.join('\n');
  const order = ['lab join', 'lab env', 'lab init', 'lab start', 'lab show', 'lab check', 'lab hint', 'lab submit', 'lab aide', 'lab avis', 'lab page', 'lab progress', 'lab update', 'lab catchup', 'lab leave', 'lab catalog', 'lab replay'];
  const positions = order.map((c) => help.indexOf(`  ${c} `));
  assert.ok(positions.every((p) => p >= 0), `commandes absentes : ${order.filter((_, i) => positions[i] < 0).join(', ')}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.match(help, /lab start <lab> \[--no-report\] +afficher la fiche d'un lab et préparer son gabarit/);
  assert.match(help, /lab replay .* rejouer les labs sur la chaîne base → solution\/<lab> \(formateur\)/);
  assert.doesNotMatch(help, /depuis son tag/);
});

test('version exigée plus récente : toute commande s’arrête avec la commande d’installation, sauf l’aide', async () => {
  const course = makeCourse();
  course.write({ id: 'x', title: 'T', seances: [], lab: '99.0.0', client: [{ dir: 'a' }, { dir: 'b' }] });
  const previous = process.env.OTHILA_LAB_ROOT;
  process.env.OTHILA_LAB_ROOT = course.root;
  try {
    for (const argv of [['env'], ['join', '--terminal', '--session', 'X', '--email', 'a@b.c', '--name', 'A'], ['leave'], ['catalog']]) {
      const io = captureIo();
      assert.equal(await main(argv, io), 3, argv.join(' '));
      assert.match(io.errors.join('\n'), /ce cours demande @othila-academy\/lab 99\.0\.0 ou plus .* npm install --save-dev --save-exact @othila-academy\/lab@99\.0\.0/, argv.join(' '));
    }
    assert.equal(await main(['--help'], captureIo()), 0);
  } finally {
    if (previous === undefined) delete process.env.OTHILA_LAB_ROOT;
    else process.env.OTHILA_LAB_ROOT = previous;
    course.cleanup();
  }
});

test("terminalIo : une question posée alors que l'entrée est fermée rend une réponse vide, la commande garde son code de sortie", () => {
  const script = "const { terminalIo } = await import(process.argv[1]); const io = terminalIo(); const a = await io.question('Note de 1 à 5 :'); console.log('réponse=' + JSON.stringify(a) + ' tty=' + io.isTTY); process.exitCode = 7;";
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, new URL('../cli.mjs', import.meta.url).href], { input: '', encoding: 'utf8' });
  assert.equal(run.status, 7, run.stderr);
  assert.match(run.stdout, /réponse="" tty=false/);
  assert.doesNotMatch(run.stderr, /unsettled/);
});
