import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../cli.mjs';
import { loadSession, saveState } from '../config.mjs';
import { feedbackSeries } from '../feedback-series.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { makeCourse, tinyLab } from '../test-helpers/course.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

const SESSION = 'GQL-TEST';
const R1 = '2026-11-27T15:40:00.000Z';
const R2 = '2026-11-27T16:10:00.000Z';
const HEADER = (n) => `┃ Le formateur demande ton avis sur ${n} lab${n > 1 ? 's' : ''} (Entrée pour passer)`;
const REMINDER = 'Le formateur demande ton avis : lance lab avis quand tu veux.';
const two = { 'index.mjs': "export const title = 'Pagination';\nexport const steps = ['observer', 'curseur'];\n", 'observer.mjs': "export const checks = [];\n", 'curseur.mjs': "export const checks = [];\n" };

let endpoint;
let course;
let tmp;
let rejection;
let ratedOnPage; // ce que le serveur dit des labs déjà notés
before(async () => {
  endpoint = await startFakeEndpoint({ learner: () => ({ feedbackEnabled: true, help: null, messages: [], feedbackRequestedAt: R1, ...(ratedOnPage ? { rated: ratedOnPage } : {}) }), reject: (e) => (rejection ? rejection(e) : null) });
  course = makeCourse({ labs: { mutations: tinyLab('Mutations'), pagination: two, schema: tinyLab('Schéma'), 'n-plus-un': tinyLab('N+1') } });
  process.env.OTHILA_LAB_ROOT = course.root;
});
after(async () => {
  await endpoint.close();
  course.cleanup();
  delete process.env.OTHILA_LAB_ROOT;
});
beforeEach(() => {
  tmp = tempLabDir();
  writeTestSession(tmp.dir, endpoint.url);
  endpoint.batches.length = 0;
  rejection = null;
  ratedOnPage = null;
  // Mutations finie, Pagination en cours à l'étape curseur, Schéma finie et déjà notée, N+1 pas commencée.
  saveState({
    hints: { 'pagination/curseur': 1 }, predictions: {},
    steps: { 'mutations/s': { state: 'vert', submitted: true, points: 100 }, 'pagination/observer': { state: 'vert', submitted: true, points: 100 }, 'schema/s': { state: 'vert', submitted: true, points: 100 } }
  });
  const voice = loadVoice(SESSION);
  voice.feedbackEnabled = true;
  voice.rated = { schema: 4 };
  saveVoice(SESSION, voice);
});
afterEach(() => tmp.cleanup());

const asked = (requestedAt = R1, feedbackEnabled = true) => ({ feedbackEnabled, help: null, messages: [], feedbackRequestedAt: requestedAt });
const series = async (answers, { learner = asked(), isTTY = true, flags = {} } = {}) => {
  const io = captureIo(answers, { isTTY });
  await feedbackSeries(io, loadSession(), learner, { flags });
  return io;
};
const sent = () => endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === 'feedback.submitted').map((e) => [e.lab, e.payload.rating, e.payload.comment ?? null]);

test('la série propose les labs commencés et pas encore notés, dans l ordre du catalogue, avec où il en est', async () => {
  const io = await series(['5', '', '2', "l'étape 2 m'a pris tout mon temps"]);
  assert.equal(io.lines[0], '');
  assert.equal(io.lines[1], HEADER(2));
  assert.ok(io.lines.includes("Mutations · tu l'as fini"));
  assert.ok(io.lines.includes("Pagination · tu en es à l'étape curseur"));
  assert.ok(!io.lines.some((l) => l.startsWith('Schéma') || l.startsWith('N+1')));
  assert.deepEqual(sent(), [['mutations', 5, null], ['pagination', 2, "l'étape 2 m'a pris tout mon temps"]]);
  assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, R1);
  assert.deepEqual(loadVoice(SESSION).rated, { schema: 4, mutations: 5, pagination: 2 });
});

test('elle n est proposée qu une fois par demande, même abandonnée', async () => {
  const first = await series(['', '']);
  assert.equal(first.lines[1], HEADER(2));
  assert.deepEqual(sent(), []);
  const again = await series(['5', '']);
  assert.deepEqual(again.lines, []);
});

test('Entrée passe un lab ; deux Entrée de suite abandonnent la série', async () => {
  // Trois labs à noter : N+1 est commencé lui aussi.
  saveState({ hints: {}, predictions: {}, steps: { 'mutations/s': { state: 'en-echec' }, 'pagination/observer': { state: 'vert' }, 'n-plus-un/s': { state: 'en-echec' } } });
  const passOne = await series(['', '3', '', '4', '']);
  assert.deepEqual(sent(), [['pagination', 3, null], ['n-plus-un', 4, null]]);
  assert.ok(passOne.lines.includes("Mutations · tu en es à l'étape s"));
  endpoint.batches.length = 0;
  const giveUp = await series(['', '', '5'], { learner: asked(R2) });
  assert.equal(giveUp.lines[1], HEADER(1), 'il ne reste que Mutations, passé tout à l heure');
  assert.deepEqual(sent(), []);
});

test('deux Entrée de suite : les labs suivants ne sont pas demandés', async () => {
  saveState({ hints: {}, predictions: {}, steps: { 'mutations/s': { state: 'en-echec' }, 'pagination/observer': { state: 'vert' }, 'n-plus-un/s': { state: 'en-echec' } } });
  const io = await series(['', '', '5']);
  assert.ok(io.lines.some((l) => l.startsWith('Mutations')) && io.lines.some((l) => l.startsWith('Pagination')));
  assert.ok(!io.lines.some((l) => l.startsWith('N+1')));
  assert.deepEqual(sent(), []);
});

test('une nouvelle demande du formateur repropose les labs toujours sans note, pas ceux notés', async () => {
  await series(['5', '', '', '']);
  const again = await series(['3', ''], { learner: asked(R2) });
  assert.equal(again.lines[1], HEADER(1));
  assert.ok(again.lines.some((l) => l.startsWith('Pagination')) && !again.lines.some((l) => l.startsWith('Mutations')));
  assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, R2);
});

test('aucun lab à noter : la demande est traitée sans rien afficher', async () => {
  const voice = loadVoice(SESSION);
  voice.rated = { schema: 4, mutations: 5, pagination: 2 };
  saveVoice(SESSION, voice);
  assert.deepEqual((await series([])).lines, []);
  assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, R1);
});

test('sans demande, avis coupés, ou serveur ancien : rien', async () => {
  for (const learner of [asked(null), asked(R1, false), { feedbackEnabled: true, help: null }, null]) {
    assert.deepEqual((await series(['5'], { learner })).lines, [], JSON.stringify(learner));
  }
  assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, null);
});

test('sans terminal interactif, ou avec --text : une ligne de rappel, une seule fois, et la série reste à proposer', async () => {
  for (const options of [{ isTTY: false }, { flags: { text: 'parce que' } }, { flags: { 'no-report': true } }]) {
    const voice = loadVoice(SESSION);
    voice.feedbackRequest = { handledAt: null, remindedAt: null };
    saveVoice(SESSION, voice);
    const io = await series(['5'], options);
    assert.deepEqual(io.lines, [REMINDER], JSON.stringify(options));
    assert.deepEqual((await series(['5'], options)).lines, [], 'pas deux fois');
    assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, null);
  }
  const later = await series(['5', '', '', '']);
  assert.equal(later.lines[1], HEADER(2), 'la série vient à la prochaine commande interactive');
});

test('--json : ni série ni rappel', async () => {
  assert.deepEqual((await series(['5'], { flags: { json: true } })).lines, []);
  assert.equal(loadVoice(SESSION).feedbackRequest.remindedAt, null);
});

test('un avis refusé par le serveur (session clôturée) arrête la série, sans exception', async () => {
  rejection = (e) => (e.type === 'feedback.submitted' ? 'session_closed' : null);
  const io = await series(['5', '', '4', '']);
  assert.ok(io.lines.some((l) => l.includes("n'a pas été transmis")));
  assert.ok(!io.lines.some((l) => l.startsWith('Pagination')));
});

test('une lecture interrompue arrête la série sans faire échouer la commande', async () => {
  const io = captureIo([], { isTTY: true });
  io.question = async () => { throw new Error('entrée fermée'); };
  await assert.doesNotReject(feedbackSeries(io, loadSession(), asked(), { flags: {} }));
  assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, R1, 'la demande est tenue pour traitée : la série s est affichée');
});

test('lab env la propose à la fin de sa sortie ; lab start jamais', async () => {
  const env = captureIo(['5', '', '', ''], { isTTY: true });
  await main(['env'], env);
  assert.ok(env.lines.includes(HEADER(2)));
  assert.deepEqual(sent().slice(0, 1), [['mutations', 5, null]]);
  const voice = loadVoice(SESSION);
  voice.feedbackRequest = { handledAt: null, remindedAt: null };
  saveVoice(SESSION, voice);
  const start = captureIo(['5', ''], { isTTY: true });
  await main(['start', 'mutations'], start);
  assert.ok(!start.lines.some((l) => l.includes('demande ton avis')));
  assert.equal(loadVoice(SESSION).feedbackRequest.handledAt, null);
});

test('un lab noté sur la page (learner.rated) n est pas reproposé par la série', async () => {
  const io = captureIo(['', ''], { isTTY: true });
  await main(['env'], io);
  assert.ok(io.lines.includes(HEADER(2)), 'sans rated, les deux labs sont proposés');
  const voice = loadVoice(SESSION);
  voice.feedbackRequest = { handledAt: null, remindedAt: null };
  saveVoice(SESSION, voice);
  ratedOnPage = { mutations: 5 };
  const again = captureIo(['', ''], { isTTY: true });
  await main(['env'], again);
  assert.ok(again.lines.includes(HEADER(1)), again.lines.join(' | '));
  assert.ok(!again.lines.some((l) => l.startsWith('Mutations')));
});
