import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { startFakeGraphql } from '../test-helpers/fake-graphql.mjs';
import { makeCourse } from '../test-helpers/course.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

const SESSION = 'GQL-TEST';
const SUGGESTION = 'Coincé ? `lab aide` prévient le formateur, discrètement.';
const ACK = /^● Le formateur a vu ta demande d'aide \(\d{2}:\d{2}\)\.$/;
const acknowledged = { feedbackEnabled: true, help: { state: 'acknowledged', requestedAt: '2026-11-26T13:32:00.000Z', acknowledgedAt: '2026-11-26T13:35:00.000Z' } };

let endpoint;
let graphql;
let tmp;
let learner;
before(async () => {
  endpoint = await startFakeEndpoint({ learner: () => learner });
  graphql = await startFakeGraphql();
  process.env.OTHILA_LAB_ROOT = fileURLToPath(new URL('../fixtures/cours/', import.meta.url));
});
after(async () => {
  await endpoint.close();
  await graphql.close();
  delete process.env.OTHILA_LAB_ROOT;
});
beforeEach(() => {
  tmp = tempLabDir();
  writeTestSession(tmp.dir, endpoint.url);
  endpoint.batches.length = 0;
  learner = { feedbackEnabled: false, help: null };
});
afterEach(() => tmp.cleanup());

const check = async (...extra) => {
  const io = captureIo();
  await main(['check', 'demo', 'one', '--url', graphql.url, '--answer', '2', ...extra], io);
  return io;
};
const openHelp = () => {
  const voice = loadVoice(SESSION);
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: 'demo', step: 'one', ackShownAt: null };
  saveVoice(SESSION, voice);
};

test('au troisième check sans progrès, la suggestion vient en dernière ligne, une seule fois', async () => {
  assert.ok(!(await check()).lines.includes(SUGGESTION));
  assert.ok(!(await check()).lines.includes(SUGGESTION));
  const third = await check();
  assert.equal(third.lines.at(-1), SUGGESTION);
  assert.match(third.lines.at(-2), /évènement\(s\) envoyé\(s\) au formateur/);
  assert.ok(!(await check()).lines.includes(SUGGESTION));
  assert.deepEqual(loadVoice(SESSION).lastStep, { lab: 'demo', step: 'one' });
});

test('pas de suggestion sans session', async () => {
  const other = tempLabDir();
  try {
    for (let i = 0; i < 3; i += 1) assert.ok(!(await check()).lines.includes(SUGGESTION));
  } finally {
    other.cleanup();
  }
});

test('pas de suggestion en --json, ni avec une demande ouverte', async () => {
  for (let i = 0; i < 4; i += 1) assert.doesNotMatch((await check('--json')).lines.join('\n'), /Coincé/);
  learner = { feedbackEnabled: false, help: { state: 'pending', requestedAt: '2026-11-26T13:32:00.000Z', acknowledgedAt: null } };
  openHelp();
  for (let i = 0; i < 4; i += 1) assert.ok(!(await check()).lines.includes(SUGGESTION));
});

test('tous les indices révélés : la suggestion vient au check en échec suivant', async () => {
  for (let i = 0; i < 3; i += 1) await main(['hint', 'demo', 'one', '--yes'], captureIo());
  assert.equal((await check()).lines.at(-1), SUGGESTION);
});

test("le retour « Le formateur a vu ta demande » s'affiche une fois, en dernière ligne de check, hint et submit", async () => {
  for (const argv of [['check', 'demo', 'one', '--url', graphql.url, '--answer', '2'], ['hint', 'demo', 'one', '--yes'], ['submit', 'demo', 'one', '--text', 'parce que']]) {
    openHelp();
    learner = acknowledged;
    const io = captureIo();
    await main(argv, io);
    assert.match(io.lines.at(-1), ACK, argv[0]);
    const again = captureIo();
    await main(argv[0] === 'hint' ? ['submit', 'demo', 'one', '--text', 'encore'] : argv, again);
    assert.ok(!again.lines.some((line) => ACK.test(line)), `${argv[0]} : une seule fois`);
  }
});

test('lab env affiche aussi le retour de prise en charge, en dernière ligne', async () => {
  openHelp();
  learner = acknowledged;
  const io = captureIo();
  await main(['env', '--endpoint', endpoint.url], io);
  assert.match(io.lines.at(-1), ACK);
});

test('hint et submit notent la dernière étape touchée', async () => {
  await main(['hint', 'demo', 'one', '--yes'], captureIo());
  assert.deepEqual(loadVoice(SESSION).lastStep, { lab: 'demo', step: 'one' });
});

test('join enregistre feedbackEnabled reçu dans la réponse de jonction', async () => {
  const cwd = process.cwd();
  const project = mkdtempSync(path.join(tmpdir(), 'lab-join-'));
  const root = process.env.OTHILA_LAB_ROOT;
  delete process.env.OTHILA_LAB_ROOT;
  process.chdir(project);
  try {
    learner = { feedbackEnabled: true, help: null };
    assert.equal(await main(['join', '--session', 'voix-1', '--email', 'n@x.fr', '--name', 'Nadia', '--endpoint', endpoint.url], captureIo()), 0);
    assert.equal(loadVoice('VOIX-1').feedbackEnabled, true);
  } finally {
    process.chdir(cwd);
    process.env.OTHILA_LAB_ROOT = root;
    rmSync(project, { recursive: true, force: true });
  }
});

// lab check <lab> lance toutes les étapes : seule l'étape touchée (la première en échec) compte pour la suggestion.
test('lab check <lab> répété sur un lab de trois étapes : une seule suggestion tant que l apprenant reste sur la première', async () => {
  const failing = "export const checks = [{ id: 'k', label: 'k', run: async () => { throw new Error('non'); } }];\n";
  const course = makeCourse({ labs: { trio: { 'index.mjs': "export const title = 'Trio';\nexport const steps = ['a', 'b', 'c'];\n", 'a.mjs': failing, 'b.mjs': failing, 'c.mjs': failing } } });
  const root = process.env.OTHILA_LAB_ROOT;
  process.env.OTHILA_LAB_ROOT = course.root;
  try {
    const suggested = [];
    for (let i = 0; i < 6; i += 1) {
      const io = captureIo();
      await main(['check', 'trio'], io);
      suggested.push(io.lines.includes(SUGGESTION));
    }
    assert.deepEqual(suggested, [false, false, true, false, false, false]);
    assert.deepEqual(loadVoice(SESSION).stagnation['trio/b'], undefined);
  } finally {
    process.env.OTHILA_LAB_ROOT = root;
    course.cleanup();
  }
});
