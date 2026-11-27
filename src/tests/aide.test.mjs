import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { loadSession } from '../config.mjs';
import { createReporter } from '../reporter.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

const SESSION = 'GQL-TEST';
const OFFLINE = 'http://127.0.0.1:1';
const pending = (requestedAt = '2026-11-26T13:32:00.000Z') => ({ state: 'pending', requestedAt, acknowledgedAt: null });

let endpoint;
let tmp;
let learner; // ce que le faux serveur répond
let rejection; // motif de rejet de tous les évènements, ou null
// Par défaut, le faux serveur tient l'état de la demande comme le vrai : ouverte au premier help.requested,
// fermée à help.cancelled.
let serverHelp;
const live = (events) => {
  for (const e of events) {
    if (e.type === 'help.requested') serverHelp ??= pending(e.at);
    if (e.type === 'help.cancelled') serverHelp = null;
  }
  return { feedbackEnabled: false, help: serverHelp };
};
before(async () => {
  endpoint = await startFakeEndpoint({ learner: (events) => (typeof learner === 'function' ? learner(events) : learner), reject: (e) => (typeof rejection === 'function' ? rejection(e) : rejection) });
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
  serverHelp = null;
  learner = live;
  rejection = null;
});
afterEach(() => tmp.cleanup());

const sent = (type) => endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === type);
const touch = (lab, step) => {
  const voice = loadVoice(SESSION);
  voice.lastStep = { lab, step };
  saveVoice(SESSION, voice);
};

test('envoie help.requested sur la dernière étape touchée, avec le message', async () => {
  touch('demo', 'one');
  const io = captureIo();
  assert.equal(await main(['aide', 'je', 'bloque'], io), 0);
  const e = sent('help.requested')[0];
  assert.deepEqual([e.lab, e.step, e.payload], ['demo', 'one', { text: 'je bloque' }]);
  assert.match(io.lines[0], /^✔ Demande transmise au formateur à \d{2}:\d{2}\.$/);
  assert.equal(io.lines[1], '  demo › one, avec ton message.');
  assert.equal(io.lines[2], "  Elle n'est visible que de lui. Pour l'annuler : lab aide --annuler");
  assert.equal(io.lines.length, 3);
  const help = loadVoice(SESSION).help;
  assert.deepEqual([help.lab, help.step, help.ackShownAt], ['demo', 'one', null]);
});

test('sans aucune étape touchée : lab et step nuls, payload vide', async () => {
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  const e = sent('help.requested')[0];
  assert.deepEqual([e.lab, e.step, e.payload], [null, null, {}]);
  assert.equal(io.lines[1], '  sans étape précise.');
});

test('lab et étape donnés en tête : ils sont la cible, le reste est le message', async () => {
  const io = captureIo();
  assert.equal(await main(['aide', 'demo', 'one', 'le check échoue'], io), 0);
  const e = sent('help.requested')[0];
  assert.deepEqual([e.lab, e.step, e.payload], ['demo', 'one', { text: 'le check échoue' }]);
  assert.equal(await main(['aide', '--annuler'], captureIo()), 0);
  endpoint.batches.length = 0;
  await main(['aide', 'demo', 'one'], io);
  assert.deepEqual(sent('help.requested')[0].payload, {});
  assert.equal(io.lines.at(-2), '  demo › one.');
});

test('hors ligne : "enregistrée", jamais "transmise" ; la demande part au lancement suivant', async () => {
  writeTestSession(tmp.dir, OFFLINE);
  const io = captureIo();
  assert.equal(await main(['aide', 'bloqué'], io), 0);
  assert.equal(io.lines[0], 'Demande enregistrée : elle partira dès que le réseau reviendra.');
  assert.doesNotMatch(io.lines.join('\n'), /transmise/);
  assert.match(io.lines.join('\n'), /lab aide --annuler/);
  assert.notEqual(loadVoice(SESSION).help, null);
  writeTestSession(tmp.dir, endpoint.url);
  await main(['hint', 'demo', 'one', '--yes'], captureIo());
  assert.equal(sent('help.requested').length, 1);
  assert.notEqual(loadVoice(SESSION).help, null);
});

test("relancée sans message : aucun second évènement, interroge /api/me et donne l'état", async () => {
  await main(['aide'], captureIo());
  const before = endpoint.meCalls();
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  assert.equal(sent('help.requested').length, 1);
  assert.equal(endpoint.meCalls(), before + 1);
  assert.match(io.lines[0], /^Ta demande de \d{2}:\d{2} est toujours en attente\.$/);
  learner = { feedbackEnabled: false, help: { ...pending(), state: 'acknowledged', acknowledgedAt: '2026-11-26T13:35:00.000Z' } };
  const seen = captureIo();
  await main(['aide'], seen);
  assert.match(seen.lines[0], /^Le formateur a vu ta demande d'aide \(\d{2}:\d{2}\)\.$/);
  assert.equal(seen.lines.length, 1);
});

test('relancée sans message, serveur muet : le dit, sans créer de seconde demande', async () => {
  await main(['aide'], captureIo());
  writeTestSession(tmp.dir, OFFLINE);
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  assert.match(io.lines[0], /^Ta demande de \d{2}:\d{2} est enregistrée\. Le serveur ne répond pas : son état est inconnu\.$/);
  assert.equal(sent('help.requested').length, 1);
});

test('relancée sans message quand le serveur a fermé la demande : en ouvre une nouvelle', async () => {
  await main(['aide'], captureIo());
  serverHelp = null; // étape passée au vert, ou « Résolue » : le serveur n'a plus de demande ouverte
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  assert.equal(sent('help.requested').length, 2);
  assert.match(io.lines[0], /^✔ Demande transmise/);
});

test('relancée avec un message : un second help.requested, requestedAt local inchangé', async () => {
  await main(['aide'], captureIo());
  const first = loadVoice(SESSION).help.requestedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await main(['aide', 'toujours', 'coincé'], captureIo()), 0);
  assert.equal(sent('help.requested').length, 2);
  assert.deepEqual(sent('help.requested')[1].payload, { text: 'toujours coincé' });
  assert.equal(loadVoice(SESSION).help.requestedAt, first);
});

test('--annuler envoie help.cancelled et ferme la demande locale', async () => {
  await main(['aide'], captureIo());
  const io = captureIo();
  assert.equal(await main(['aide', '--annuler'], io), 0);
  const e = sent('help.cancelled')[0];
  assert.deepEqual([e.lab, e.step, e.payload], [null, null, {}]);
  assert.equal(io.lines[0], "Demande d'aide annulée.");
  assert.equal(loadVoice(SESSION).help, null);
});

test('--annuler hors ligne : annulation enregistrée', async () => {
  writeTestSession(tmp.dir, OFFLINE);
  const io = captureIo();
  assert.equal(await main(['aide', '--annuler'], io), 0);
  assert.equal(io.lines[0], 'Annulation enregistrée : elle partira dès que le réseau reviendra.');
});

test('serveur ancien (unknown_type) : code 1, message clair, aucune demande locale', async () => {
  rejection = 'unknown_type';
  learner = undefined;
  const io = captureIo();
  assert.equal(await main(['aide', 'bloqué'], io), 1);
  assert.match(io.lines.join('\n'), /rejeté/);
  assert.match(io.lines.join('\n'), /ce serveur ne connaît pas encore la demande d'aide : préviens le formateur de vive voix/);
  assert.doesNotMatch(io.lines.join('\n'), /transmise/);
  assert.equal(loadVoice(SESSION).help, null);
});

test('le retour de prise en charge reçu à l envoi s affiche en dernière ligne', async () => {
  await main(['aide'], captureIo());
  learner = { feedbackEnabled: false, help: { ...pending(), state: 'acknowledged', acknowledgedAt: '2026-11-26T13:35:00.000Z' } };
  const io = captureIo();
  await main(['aide', 'encore'], io);
  assert.match(io.lines.at(-1), /^● Le formateur a vu ta demande d'aide \(\d{2}:\d{2}\)\.$/);
});

test('sans session : code 3 ; message de 281 caractères : code 3, rien envoyé', async () => {
  const long = captureIo();
  assert.equal(await main(['aide', 'x'.repeat(281)], long), 3);
  assert.match(long.errors[0], /280 caractères au plus \(281 reçus\)/);
  assert.equal(await main(['aide', 'x'.repeat(280)], captureIo()), 0);
  endpoint.batches.length = 0;
  const other = tempLabDir();
  try {
    const io = captureIo();
    assert.equal(await main(['aide'], io), 3);
    assert.equal(io.errors[0], "lab aide demande une session : lance d'abord npx lab join");
    assert.equal(endpoint.batches.length, 0);
  } finally {
    other.cleanup();
  }
});

// Revue finale : lab aide sans message ne doit jamais doubler une demande que le serveur connaît déjà.
test('second poste : la demande ouverte côté serveur est adoptée, lab aide sans message n émet rien et donne l état', async () => {
  learner = { feedbackEnabled: false, help: pending('2026-11-26T13:32:00.000Z') };
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  assert.equal(sent('help.requested').length, 0);
  assert.match(io.lines[0], /^Ta demande de \d{2}:\d{2} est toujours en attente\.$/);
  assert.equal(loadVoice(SESSION).help.requestedAt, '2026-11-26T13:32:00.000Z');
});

test('demande faite hors ligne, puis lab aide sans message une fois le réseau revenu : elle part telle quelle, sans seconde demande', async () => {
  learner = (events) => ({ feedbackEnabled: false, help: events.some((e) => e.type === 'help.requested') ? pending() : null });
  writeTestSession(tmp.dir, OFFLINE);
  await main(['aide', 'je ne comprends pas X'], captureIo());
  writeTestSession(tmp.dir, endpoint.url);
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  assert.equal(sent('help.requested').length, 1);
  assert.deepEqual(sent('help.requested')[0].payload, { text: 'je ne comprends pas X' });
  assert.match(io.lines[0], /^Ta demande de \d{2}:\d{2} est toujours en attente\.$/);
});

// Points mineurs de la revue finale.
test("un vieil évènement rejeté dans le même lot n'empêche pas la demande d'être transmise", async () => {
  rejection = (e) => (e.type === 'hint.revealed' ? 'invalid_payload' : null);
  createReporter({ config: loadSession() }).record('hint.revealed', { lab: 'demo', step: 'one', payload: { level: 1 } });
  const io = captureIo();
  assert.equal(await main(['aide', 'bloqué'], io), 0);
  assert.match(io.lines[0], /^✔ Demande transmise/);
  assert.doesNotMatch(io.lines.join('\n'), /ne connaît pas encore/);
  assert.notEqual(loadVoice(SESSION).help, null);
});

test('session clôturée depuis plus de 24 h : le dit, sans parler de serveur ancien', async () => {
  rejection = () => 'session_closed';
  learner = undefined;
  const io = captureIo();
  assert.equal(await main(['aide', 'bloqué'], io), 1);
  assert.match(io.lines.join('\n'), /La session est clôturée : ta demande n'a pas été transmise au formateur\./);
  assert.doesNotMatch(io.lines.join('\n'), /ne connaît pas encore|transmise au formateur à/);
  assert.equal(loadVoice(SESSION).help, null);
});

test('session clôturée, pendant la grâce : le serveur ferme la demande aussitôt, la commande ne dit pas « transmise »', async () => {
  learner = { feedbackEnabled: false, help: null };
  const io = captureIo();
  assert.equal(await main(['aide', 'bloqué'], io), 1);
  assert.equal(io.lines[0], "La session est clôturée : ta demande n'a pas été transmise au formateur.");
  assert.doesNotMatch(io.lines.join('\n'), /Demande transmise/);
  assert.equal(loadVoice(SESSION).help, null);
});

test("--annuler rejeté : le dit, code 1", async () => {
  await main(['aide'], captureIo());
  rejection = () => 'unknown_type';
  const io = captureIo();
  assert.equal(await main(['aide', '--annuler'], io), 1);
  assert.doesNotMatch(io.lines.join('\n'), /Demande d'aide annulée/);
  assert.match(io.lines.join('\n'), /l'annulation n'a pas été prise en compte par le serveur/);
});

test('demande faite hors ligne puis rejetée plus tard par un serveur ancien : la demande locale est effacée', async () => {
  writeTestSession(tmp.dir, OFFLINE);
  await main(['aide', 'bloqué'], captureIo());
  assert.notEqual(loadVoice(SESSION).help, null);
  writeTestSession(tmp.dir, endpoint.url);
  rejection = (e) => (e.type === 'help.requested' ? 'unknown_type' : null);
  learner = undefined;
  await main(['hint', 'demo', 'one', '--yes'], captureIo());
  assert.equal(loadVoice(SESSION).help, null);
});

test('lab aide relancé pour savoir où en est sa demande : la réponse écrite du formateur s affiche, à la place de « a vu ta demande »', async () => {
  const requestedAt = new Date().toISOString();
  const voice = loadVoice(SESSION);
  voice.help = { requestedAt, lab: 'demo', step: 'one', ackShownAt: null };
  saveVoice(SESSION, voice);
  learner = {
    feedbackEnabled: false, help: { state: 'acknowledged', requestedAt, acknowledgedAt: requestedAt },
    messages: [{ id: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f', at: requestedAt, kind: 'help-reply', text: 'Compare ton total à first.' }]
  };
  const io = captureIo();
  assert.equal(await main(['aide'], io), 0);
  assert.ok(io.lines.some((l) => l.startsWith("┃ Réponse à ta demande d'aide")), io.lines.join(' | '));
  assert.ok(io.lines.includes('┃ Compare ton total à first.'));
  assert.ok(!io.lines.some((l) => l.includes('Le formateur a vu ta demande')));
  assert.equal(endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === 'help.requested').length, 0, 'aucune seconde demande');
});
