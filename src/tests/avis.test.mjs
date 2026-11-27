import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { saveState } from '../config.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { makeCourse } from '../test-helpers/course.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

const SESSION = 'GQL-TEST';
const OFFLINE = 'http://127.0.0.1:1';
const THANKS = "✔ Merci, c'est transmis au formateur.";
const FIXTURE = fileURLToPath(new URL('../fixtures/cours/', import.meta.url));

let endpoint;
let tmp;
let learner;
let rejection;
before(async () => {
  endpoint = await startFakeEndpoint({ learner: (events) => (typeof learner === 'function' ? learner(events) : learner), reject: (e) => (typeof rejection === 'function' ? rejection(e) : rejection) });
  process.env.OTHILA_LAB_ROOT = FIXTURE;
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
  rejection = null;
});
afterEach(() => tmp.cleanup());

const sent = (type = 'feedback.submitted') => endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === type);
const setVoice = (patch) => saveVoice(SESSION, { ...loadVoice(SESSION), ...patch });

test('lab avis envoie feedback.submitted : lab, step nul, note et commentaire', async () => {
  const io = captureIo(['4', 'consigne floue']);
  assert.equal(await main(['avis', 'demo'], io), 0);
  const e = sent()[0];
  assert.deepEqual([e.lab, e.step, e.payload], ['demo', null, { rating: 4, comment: 'consigne floue' }]);
  assert.equal(io.lines[0], 'Ton avis sur le lab « Lab de démonstration » (Entrée pour passer)');
  assert.equal(io.lines.at(-1), THANKS);
  assert.equal(loadVoice(SESSION).rated.demo, 4);
});

test('Entrée à la note : rien envoyé ; Entrée au commentaire : la note seule', async () => {
  const skip = captureIo(['']);
  assert.equal(await main(['avis', 'demo'], skip), 0);
  assert.equal(sent().length, 0);
  assert.equal(skip.lines.at(-1), 'Aucun avis envoyé.');
  assert.equal(loadVoice(SESSION).rated.demo, undefined);
  assert.equal(await main(['avis', 'demo'], captureIo(['5', ''])), 0);
  assert.deepEqual(sent()[0].payload, { rating: 5 });
});

test('note invalide redemandée ; commentaire trop long redemandé', async () => {
  const io = captureIo(['6', 'abc', '2.5', '3', 'x'.repeat(1001), 'court']);
  assert.equal(await main(['avis', 'demo'], io), 0);
  assert.deepEqual(sent()[0].payload, { rating: 3, comment: 'court' });
  assert.equal(io.lines.filter((l) => l === '  une note de 1 à 5, ou Entrée pour passer').length, 3);
  assert.equal(io.lines.filter((l) => l === '  1000 caractères au plus').length, 1);
});

test('avis fermés côté serveur : le dit et ne demande rien ; ouverts à l instant : demande', async () => {
  setVoice({ feedbackEnabled: true });
  learner = { feedbackEnabled: false, help: null };
  const closed = captureIo(['4']);
  assert.equal(await main(['avis', 'demo'], closed), 0);
  assert.deepEqual(closed.lines, ['Les avis ne sont pas ouverts pour cette session.']);
  assert.equal(sent().length, 0);
  learner = { feedbackEnabled: true, help: null };
  assert.equal(await main(['avis', 'demo'], captureIo(['4', ''])), 0);
  assert.equal(sent().length, 1);
  assert.equal(endpoint.meCalls() >= 2, true);
});

test('sans réseau : se fie au dernier état connu, demande s il est inconnu', async () => {
  writeTestSession(tmp.dir, OFFLINE);
  const unknown = captureIo(['4', '']);
  assert.equal(await main(['avis', 'demo'], unknown), 0);
  assert.equal(unknown.lines.at(-1), 'Avis enregistré : il partira dès que le réseau reviendra.');
  assert.equal(loadVoice(SESSION).rated.demo, 4);
  setVoice({ feedbackEnabled: false });
  const closed = captureIo(['4']);
  await main(['avis', 'demo'], closed);
  assert.deepEqual(closed.lines, ['Les avis ne sont pas ouverts pour cette session.']);
});

test('rappelle la note précédente', async () => {
  await main(['avis', 'demo'], captureIo(['2', '']));
  const io = captureIo(['']);
  await main(['avis', 'demo'], io);
  assert.equal(io.lines[1], 'Tu as déjà noté ce lab 2 sur 5. Une nouvelle note remplace l\'ancienne.');
});

test('sans argument : le lab de la dernière étape touchée ; sans rien, demande de préciser', async () => {
  const none = captureIo(['4']);
  assert.equal(await main(['avis'], none), 3);
  assert.equal(none.errors[0], 'précise le lab : lab avis <lab>');
  setVoice({ lastStep: { lab: 'demo', step: 'one' } });
  assert.equal(await main(['avis'], captureIo(['4', ''])), 0);
  assert.equal(sent()[0].lab, 'demo');
});

test("lab pas fini : l'étape atteinte et son rang ; pas commencé : le dit", async () => {
  const step = "export const checks = [{ id: 'k', label: 'k', run: async () => {} }];\n";
  const course = makeCourse({ labs: { trio: { 'index.mjs': "export const title = 'Trio';\nexport const steps = ['a', 'b', 'c'];\n", 'a.mjs': step, 'b.mjs': step, 'c.mjs': step } } });
  process.env.OTHILA_LAB_ROOT = course.root;
  try {
    const fresh = captureIo(['']);
    await main(['avis', 'trio'], fresh);
    assert.equal(fresh.lines[1], "Tu n'as pas encore commencé ce lab.");
    saveState({ hints: { 'trio/b': 1 }, predictions: {}, steps: { 'trio/a': { state: 'vert', submitted: true } } });
    const io = captureIo(['']);
    await main(['avis', 'trio'], io);
    assert.equal(io.lines[0], 'Ton avis sur le lab « Trio » (Entrée pour passer)');
    assert.equal(io.lines[1], "Tu en es à l'étape b, 2 étape(s) sur 3.");
    saveState({ hints: {}, predictions: {}, steps: Object.fromEntries(['a', 'b', 'c'].map((s) => [`trio/${s}`, { state: 'vert', submitted: true }])) });
    const done = captureIo(['']);
    await main(['avis', 'trio'], done);
    assert.equal(done.lines[1], 'Aucun avis envoyé.');
    assert.doesNotMatch(done.lines.join('\n'), /Tu en es|pas encore commencé/);
  } finally {
    process.env.OTHILA_LAB_ROOT = FIXTURE;
    course.cleanup();
  }
});

test('sans session : code 3 ; lab inconnu : code 3', async () => {
  assert.equal(await main(['avis', 'inconnu'], captureIo(['4'])), 3);
  const other = tempLabDir();
  try {
    const io = captureIo();
    assert.equal(await main(['avis', 'demo'], io), 3);
    assert.equal(io.errors[0], "lab avis demande une session : lance d'abord npx lab join");
  } finally {
    other.cleanup();
  }
});

test("serveur ancien : rejet annoncé, la note n'est pas retenue", async () => {
  rejection = 'unknown_type';
  const io = captureIo(['4', '']);
  assert.equal(await main(['avis', 'demo'], io), 1);
  assert.match(io.lines.join('\n'), /ce serveur ne connaît pas encore les avis/);
  assert.ok(!io.lines.includes(THANKS));
  assert.equal(loadVoice(SESSION).rated.demo, undefined);
});

const submit = (io, ...extra) => main(['submit', 'demo', 'one', ...extra], io);

test('submit de la dernière étape, TTY, avis activés : pose la question une fois', async () => {
  const io = captureIo(['Une phrase.', '', '4', 'bien dosé'], { isTTY: true });
  assert.equal(await submit(io), 0);
  const labDone = io.lines.findIndex((l) => l.startsWith('Lab terminé.'));
  assert.equal(io.lines[labDone + 2], 'Ton avis sur ce lab (Entrée pour passer)');
  assert.deepEqual(sent()[0].payload, { rating: 4, comment: 'bien dosé' });
  assert.equal(sent()[0].step, null);
  assert.equal(io.lines.at(-1), THANKS);
  const again = captureIo(['Encore.', ''], { isTTY: true });
  await submit(again);
  assert.doesNotMatch(again.lines.join('\n'), /Ton avis/);
  assert.equal(sent().length, 1);
});

test('question passée par Entrée : rien envoyé, et elle ne revient pas', async () => {
  const io = captureIo(['Une phrase.', '', ''], { isTTY: true });
  await submit(io);
  assert.match(io.lines.join('\n'), /Ton avis sur ce lab/);
  assert.equal(sent().length, 0);
  assert.equal(loadVoice(SESSION).rated.demo, 'passe');
  const again = captureIo(['Encore.', ''], { isTTY: true });
  await submit(again);
  assert.doesNotMatch(again.lines.join('\n'), /Ton avis/);
  const asked = captureIo(['3', '']);
  await main(['avis', 'demo'], asked);
  assert.doesNotMatch(asked.lines.join('\n'), /déjà noté/);
  assert.equal(sent().length, 1);
});

test('submit --text, ou sans TTY, ou avis fermés : aucune question', async () => {
  const text = captureIo(['4'], { isTTY: true });
  await submit(text, '--text', 'Une phrase.');
  const noTty = captureIo(['Une phrase.', '', '4']);
  await submit(noTty);
  learner = { feedbackEnabled: false, help: null };
  const closed = captureIo(['Une phrase.', '', '4'], { isTTY: true });
  await submit(closed);
  for (const io of [text, noTty, closed]) assert.doesNotMatch(io.lines.join('\n'), /Ton avis/);
  assert.equal(sent().length, 0);
});

test('submit hors ligne : la question suit le dernier état connu, strictement activé', async () => {
  writeTestSession(tmp.dir, OFFLINE);
  const unknown = captureIo(['Une phrase.', '', '4'], { isTTY: true });
  await submit(unknown);
  assert.doesNotMatch(unknown.lines.join('\n'), /Ton avis/);
  setVoice({ feedbackEnabled: true });
  const known = captureIo(['Une phrase.', '', '4', ''], { isTTY: true });
  await submit(known);
  assert.match(known.lines.join('\n'), /Ton avis sur ce lab/);
  assert.equal(known.lines.at(-1), 'Avis enregistré : il partira dès que le réseau reviendra.');
});

// Points mineurs de la revue finale.
test('lab fini puis check relancé (étapes acquises, soumission rouverte) : pas de « Tu en es à l étape »', async () => {
  saveState({ hints: {}, predictions: {}, steps: { 'demo/one': { state: 'en-echec', submitted: false, points: 100 } } });
  const io = captureIo(['']);
  await main(['avis', 'demo'], io);
  assert.doesNotMatch(io.lines.join('\n'), /Tu en es|pas encore commencé/);
});

test('session clôturée : un avis rejeté en session_closed le dit, sans parler de serveur ancien', async () => {
  rejection = () => 'session_closed';
  const io = captureIo(['4', '']);
  assert.equal(await main(['avis', 'demo'], io), 1);
  assert.match(io.lines.join('\n'), /La session est clôturée : ton avis n'a pas été transmis\./);
  assert.doesNotMatch(io.lines.join('\n'), /ne connaît pas encore/);
});

test('submit : le retour du serveur reçu à l envoi de l avis est appliqué et affiché', async () => {
  const voice = loadVoice(SESSION);
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: 'demo', step: 'one', ackShownAt: null };
  saveVoice(SESSION, voice);
  const pendingHelp = { state: 'pending', requestedAt: '2026-11-26T13:32:00.000Z', acknowledgedAt: null };
  learner = (events) => ({
    feedbackEnabled: true,
    help: events.some((e) => e.type === 'feedback.submitted') ? { ...pendingHelp, state: 'acknowledged', acknowledgedAt: '2026-11-26T13:35:00.000Z' } : pendingHelp
  });
  const io = captureIo(['Une phrase.', '', '4', ''], { isTTY: true });
  await submit(io);
  assert.match(io.lines.at(-1), /^● Le formateur a vu ta demande d'aide \(\d{2}:\d{2}\)\.$/);
});

// La page de l'apprenant (0.18.0) : une note donnée sur la page revient dans learner.rated, et la commande s'y fie.
test('un lab déjà noté sur la page : lab submit de la dernière étape ne pose pas la question', async () => {
  learner = { feedbackEnabled: true, help: null, rated: { demo: 4 } };
  const io = captureIo(['Une phrase.', ''], { isTTY: true });
  assert.equal(await submit(io), 0);
  assert.ok(io.lines.some((l) => l.startsWith('Lab terminé.')));
  assert.doesNotMatch(io.lines.join('\n'), /Ton avis sur ce lab/);
  assert.equal(sent().length, 0);
  assert.equal(loadVoice(SESSION).rated.demo, 4);
});

test('un lab déjà noté sur la page : lab avis rappelle cette note, et permet toujours de la remplacer', async () => {
  learner = { feedbackEnabled: true, help: null, rated: { demo: 4 } };
  const io = captureIo(['2', ''], { isTTY: true });
  assert.equal(await main(['avis', 'demo'], io), 0);
  assert.ok(io.lines.includes("Tu as déjà noté ce lab 4 sur 5. Une nouvelle note remplace l'ancienne."), io.lines.join(' | '));
  assert.deepEqual(sent()[0].payload, { rating: 2 });
});
