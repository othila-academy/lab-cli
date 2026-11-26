import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

let endpoint;
let tmp;
let learner;
before(async () => {
  endpoint = await startFakeEndpoint({ learner: () => learner });
  process.env.OTHILA_LAB_ROOT = fileURLToPath(new URL('../fixtures/cours/', import.meta.url));
});
after(async () => {
  await endpoint.close();
  delete process.env.OTHILA_LAB_ROOT;
});
beforeEach(() => {
  tmp = tempLabDir();
  writeTestSession(tmp.dir, endpoint.url);
  endpoint.batches.length = 0;
  learner = { feedbackEnabled: true, help: null };
});
afterEach(() => tmp.cleanup());

const sent = (type = 'lab.started') => endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === type);

test('lab start envoie lab.started : le lab, étape nulle, charge vide, après la fiche', async () => {
  const io = captureIo();
  assert.equal(await main(['start', 'demo'], io), 0);
  const e = sent()[0];
  assert.deepEqual([e.lab, e.step, e.payload], ['demo', null, {}]);
  assert.match(io.lines[0], /Lab de démonstration/);
  assert.match(io.lines.at(-1), /^1 évènement\(s\) envoyé\(s\) au formateur$/);
});

test('lab intégré : lab.started part aussi', async () => {
  assert.equal(await main(['start', 'prise-en-main'], captureIo()), 0);
  assert.deepEqual([sent()[0].lab, sent()[0].step], ['prise-en-main', null]);
});

test("--no-report : la fiche, aucun évènement, aucune ligne d'envoi", async () => {
  const io = captureIo();
  assert.equal(await main(['start', 'demo', '--no-report'], io), 0);
  assert.equal(endpoint.batches.length, 0);
  assert.match(io.lines[0], /Lab de démonstration/);
  assert.doesNotMatch(io.lines.join('\n'), /évènement|non connecté/);
});

test("sans session : la fiche et l'invitation à lab join, code 0", async () => {
  const other = tempLabDir();
  try {
    const io = captureIo();
    assert.equal(await main(['start', 'demo'], io), 0);
    assert.match(io.lines[0], /Lab de démonstration/);
    assert.match(io.lines.at(-1), /^non connecté à une session/);
    assert.equal(endpoint.batches.length, 0);
  } finally {
    other.cleanup();
  }
});

test("hors ligne : la fiche s'affiche, l'évènement attend dans la boîte d'envoi", async () => {
  writeTestSession(tmp.dir, 'http://127.0.0.1:1');
  const io = captureIo();
  assert.equal(await main(['start', 'demo'], io), 0);
  assert.match(io.lines[0], /Lab de démonstration/);
  assert.match(io.lines.at(-1), /^hors ligne : 1 évènement\(s\) conservé\(s\)/);
  writeTestSession(tmp.dir, endpoint.url);
  await main(['hint', 'demo', 'one', '--yes'], captureIo());
  assert.equal(sent().length, 1);
});

test("le retour « Le formateur a vu ta demande » s'affiche en dernière ligne ; jamais de question d'avis", async () => {
  const voice = loadVoice('GQL-TEST');
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: 'demo', step: 'one', ackShownAt: null };
  saveVoice('GQL-TEST', voice);
  learner = { feedbackEnabled: true, help: { state: 'acknowledged', requestedAt: voice.help.requestedAt, acknowledgedAt: '2026-11-26T13:35:00.000Z' } };
  const io = captureIo(['4'], { isTTY: true });
  assert.equal(await main(['start', 'demo'], io), 0);
  assert.match(io.lines.at(-1), /^● Le formateur a vu ta demande d'aide \(\d{2}:\d{2}\)\.$/);
  assert.doesNotMatch(io.lines.join('\n'), /Ton avis|Note de 1 à 5/);
  assert.equal(sent('feedback.submitted').length, 0);
});

test('lab inconnu : code 3, aucun évènement', async () => {
  assert.equal(await main(['start', 'inconnu'], captureIo()), 3);
  assert.equal(endpoint.batches.length, 0);
});
