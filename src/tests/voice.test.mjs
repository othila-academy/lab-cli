import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyLearner, helpTarget, hhmm, lastTouched, loadVoice, noteCheck, saveVoice, shouldSuggest, voiceAfterFlush } from '../voice.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir } from '../test-helpers/tmp.mjs';

let tmp;
beforeEach(() => { tmp = tempLabDir(); });
afterEach(() => tmp.cleanup());

const empty = { hints: {}, predictions: {}, steps: {} };

test("l'état est rangé par code de session, avec ses valeurs par défaut", () => {
  assert.deepEqual(loadVoice('S-A'), { feedbackEnabled: null, help: null, rated: {}, suggested: {}, stagnation: {}, lastStep: null, shownMessages: [], feedbackRequest: { handledAt: null, remindedAt: null } });
  const a = loadVoice('S-A');
  a.rated.demo = 4;
  saveVoice('S-A', a);
  assert.deepEqual(loadVoice('S-B').rated, {});
  assert.equal(loadVoice('S-A').rated.demo, 4);
});

test('un fichier voice.json illisible revient aux valeurs par défaut', () => {
  writeFileSync(path.join(tmp.dir, 'voice.json'), '{ pas du json');
  assert.equal(loadVoice('S-A').help, null);
});

test('noteCheck : 1, puis +1 sans progrès, puis 1 quand passed augmente', () => {
  const voice = loadVoice('S');
  assert.equal(noteCheck(voice, 'demo/one', 1), 1);
  assert.equal(noteCheck(voice, 'demo/one', 1), 2);
  assert.equal(noteCheck(voice, 'demo/one', 0), 3);
  assert.equal(noteCheck(voice, 'demo/one', 2), 1);
  assert.equal(noteCheck(voice, 'demo/two', 0), 1);
});

test('shouldSuggest : au troisième check sans progrès, une seule fois, jamais avec une demande ouverte', () => {
  const voice = loadVoice('S');
  const hints = { hintsRevealed: 0, hintsTotal: 3 };
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 2, ...hints }), false);
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 3, ...hints }), true);
  voice.suggested['demo/one'] = true;
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 4, ...hints }), false);
  assert.equal(shouldSuggest(voice, 'demo/two', { streak: 3, ...hints }), true);
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: 'demo', step: 'one', ackShownAt: null };
  assert.equal(shouldSuggest(voice, 'demo/two', { streak: 3, ...hints }), false);
});

test('shouldSuggest : tous les indices révélés suffisent ; une étape sans indice ne déclenche pas', () => {
  const voice = loadVoice('S');
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 1, hintsRevealed: 3, hintsTotal: 3 }), true);
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 1, hintsRevealed: 2, hintsTotal: 3 }), false);
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 1, hintsRevealed: 0, hintsTotal: 0 }), false);
});

test("helpTarget : l'étape touchée ; la suivante si elle est verte ou soumise ; elle-même si le lab est fini ; null sans rien", () => {
  const steps = ['a', 'b'];
  const last = { lab: 'demo', step: 'a' };
  assert.equal(helpTarget({ last: null, state: empty, steps }), null);
  assert.deepEqual(helpTarget({ last, state: empty, steps }), { lab: 'demo', step: 'a' });
  assert.deepEqual(helpTarget({ last, state: { ...empty, steps: { 'demo/a': { state: 'en-echec' } } }, steps }), { lab: 'demo', step: 'a' });
  assert.deepEqual(helpTarget({ last, state: { ...empty, steps: { 'demo/a': { state: 'vert' } } }, steps }), { lab: 'demo', step: 'b' });
  assert.deepEqual(helpTarget({ last, state: { ...empty, steps: { 'demo/a': { state: 'en-echec', submitted: true } } }, steps }), { lab: 'demo', step: 'b' });
  assert.deepEqual(helpTarget({ last: { lab: 'demo', step: 'b' }, state: { ...empty, steps: { 'demo/b': { state: 'vert' } } }, steps }), { lab: 'demo', step: 'b' });
});

test("lastTouched : l'étape notée, sinon la plus avancée du catalogue ayant une trace locale", () => {
  const keys = ['demo/a', 'demo/b', 'autre/x'];
  const voice = loadVoice('S');
  assert.equal(lastTouched(voice, empty, keys), null);
  assert.deepEqual(lastTouched(voice, { ...empty, hints: { 'demo/b': 1 }, steps: { 'demo/a': {} } }, keys), { lab: 'demo', step: 'b' });
  assert.deepEqual(lastTouched(voice, { ...empty, predictions: { 'autre/x': {} } }, keys), { lab: 'autre', step: 'x' });
  voice.lastStep = { lab: 'demo', step: 'a' };
  assert.deepEqual(lastTouched(voice, { ...empty, hints: { 'demo/b': 1 } }, keys), { lab: 'demo', step: 'a' });
});

test('applyLearner : affiche la prise en charge une fois par acknowledgedAt', () => {
  const voice = loadVoice('S');
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: 'demo', step: 'one', ackShownAt: null };
  const acknowledgedAt = '2026-11-26T13:35:00.000Z';
  const learner = { feedbackEnabled: true, help: { state: 'acknowledged', requestedAt: voice.help.requestedAt, acknowledgedAt } };
  assert.deepEqual(applyLearner(voice, learner), [`● Le formateur a vu ta demande d'aide (${hhmm(acknowledgedAt)}).`]);
  assert.equal(voice.feedbackEnabled, true);
  assert.deepEqual(applyLearner(voice, learner), []);
  const again = { ...learner, help: { ...learner.help, acknowledgedAt: '2026-11-26T13:50:00.000Z' } };
  assert.equal(applyLearner(voice, again).length, 1);
});

test('applyLearner : en attente, rien à afficher ; help nul ferme la demande locale ; learner absent ne change rien', () => {
  const voice = loadVoice('S');
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: null, step: null, ackShownAt: null };
  assert.deepEqual(applyLearner(voice, null), []);
  assert.deepEqual(applyLearner(voice, undefined), []);
  assert.notEqual(voice.help, null);
  assert.equal(voice.feedbackEnabled, null);
  assert.deepEqual(applyLearner(voice, { feedbackEnabled: false, help: { state: 'pending', requestedAt: voice.help.requestedAt, acknowledgedAt: null } }), []);
  assert.notEqual(voice.help, null);
  assert.deepEqual(applyLearner(voice, { feedbackEnabled: false, help: null }), []);
  assert.equal(voice.help, null);
  assert.equal(voice.feedbackEnabled, false);
});

test('applyLearner : une demande connue du serveur et pas de ce poste (autre poste) est adoptée', () => {
  const voice = loadVoice('S');
  const requestedAt = '2026-11-26T13:32:00.000Z';
  assert.deepEqual(applyLearner(voice, { feedbackEnabled: true, help: { state: 'pending', requestedAt, acknowledgedAt: null } }), []);
  assert.deepEqual(voice.help, { requestedAt, lab: null, step: null, ackShownAt: null });
  assert.equal(shouldSuggest(voice, 'demo/one', { streak: 3, hintsRevealed: 0, hintsTotal: 3 }), false);
  const seen = applyLearner(voice, { feedbackEnabled: true, help: { state: 'acknowledged', requestedAt, acknowledgedAt: '2026-11-26T13:35:00.000Z' } });
  assert.equal(seen.length, 1);
});

test('hhmm : heure locale sur deux chiffres', () => {
  assert.match(hhmm('2026-11-26T03:05:00.000Z'), /^\d{2}:\d{2}$/);
  const d = new Date('2026-11-26T03:05:00.000Z');
  assert.equal(hhmm(d.toISOString()), `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
});

test('voiceAfterFlush : applique le retour, enregistre et affiche ; sans session ou sans retour, rien', () => {
  const config = { session: 'S' };
  const voice = loadVoice('S');
  voice.help = { requestedAt: '2026-11-26T13:32:00.000Z', lab: 'demo', step: 'one', ackShownAt: null };
  saveVoice('S', voice);
  const io = captureIo();
  voiceAfterFlush(io, config, { learner: null });
  voiceAfterFlush(io, null, { learner: { feedbackEnabled: true, help: null } });
  assert.deepEqual(io.lines, []);
  voiceAfterFlush(io, config, { learner: { feedbackEnabled: true, help: { state: 'acknowledged', requestedAt: 'x', acknowledgedAt: '2026-11-26T13:35:00.000Z' } } });
  assert.match(io.lines[0], /^● Le formateur a vu ta demande d'aide \(\d{2}:\d{2}\)\.$/);
  assert.equal(loadVoice('S').help.ackShownAt, '2026-11-26T13:35:00.000Z');
  assert.equal(loadVoice('S').feedbackEnabled, true);
});

test('applyLearner recopie les labs déjà notés : le serveur fait foi, une note donnée sur la page remplace un « passe » local', () => {
  const voice = loadVoice('S');
  voice.rated = { demo: 'passe', autre: 3 };
  applyLearner(voice, { feedbackEnabled: true, help: null, rated: { demo: 4, nouveau: 5 } });
  assert.deepEqual(voice.rated, { demo: 4, autre: 3, nouveau: 5 });
});

test('applyLearner : un rated absent ou malformé ne change rien', () => {
  const voice = loadVoice('S');
  voice.rated = { demo: 2 };
  for (const rated of [undefined, null, 'x', [4], { demo: 'cinq', autre: 9, encore: 0, vide: null }]) {
    applyLearner(voice, { feedbackEnabled: true, help: null, rated });
    assert.deepEqual(voice.rated, { demo: 2 }, JSON.stringify(rated));
  }
});
