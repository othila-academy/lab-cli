import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

const SESSION = 'GQL-TEST';
const now = new Date();
const at = (daysAgo, h, m) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m).toISOString();
const A = { id: '11111111-1111-4111-8111-111111111111', at: at(1, 16, 50), kind: 'group', text: 'Pour demain : terminez le lab Mutations si ce n est pas fait.', displayedAt: at(1, 16, 55) };
const B = { id: '22222222-2222-4222-8222-222222222222', at: at(0, 10, 15), kind: 'direct', text: 'Ton serveur tourne sur le port 4001,\npas 4000.', displayedAt: null };
const C = { id: '33333333-3333-4333-8333-333333333333', at: at(0, 10, 42), kind: 'help-reply', text: 'Compare ton total à first.', displayedAt: null };

let endpoint;
let old;
let tmp;
let list;
before(async () => {
  endpoint = await startFakeEndpoint({ learner: () => ({ feedbackEnabled: false, help: null, messages: [] }), messages: () => list });
  old = await startFakeEndpoint({ learner: () => ({ feedbackEnabled: false, help: null }) });
  process.env.OTHILA_LAB_ROOT = fileURLToPath(new URL('../fixtures/cours/', import.meta.url));
});
after(async () => {
  await endpoint.close();
  await old.close();
  delete process.env.OTHILA_LAB_ROOT;
});
beforeEach(() => {
  tmp = tempLabDir();
  writeTestSession(tmp.dir, endpoint.url);
  endpoint.batches.length = 0;
  list = [A, B, C];
});
afterEach(() => tmp.cleanup());

const messages = async () => {
  const io = captureIo();
  const code = await main(['messages'], io);
  return { io, code };
};
const acks = () => endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === 'message.displayed').map((e) => e.payload.messageId);

test('lab messages : tous les messages, du plus ancien au plus récent, les nouveaux marqués', async () => {
  const { io, code } = await messages();
  assert.equal(code, 0);
  assert.deepEqual(io.lines, [
    'hier 16:50 · au groupe',
    '  Pour demain : terminez le lab Mutations si ce n est pas fait.',
    '',
    '10:15 · pour toi · nouveau',
    '  Ton serveur tourne sur le port 4001,',
    '  pas 4000.',
    '',
    "10:42 · réponse à ta demande d'aide · nouveau",
    '  Compare ton total à first.'
  ]);
});

test('les nouveaux sont accusés, et l accusé part aussitôt ; relancer ne les marque plus et n accuse plus', async () => {
  await messages();
  assert.deepEqual(acks(), [B.id, C.id]);
  assert.deepEqual(loadVoice(SESSION).shownMessages.sort(), [A.id, B.id, C.id].sort());
  const again = await messages();
  assert.ok(!again.io.lines.some((l) => l.includes('nouveau')));
  assert.deepEqual(acks(), [B.id, C.id]);
});

test('un message déjà affiché par ce poste n est pas « nouveau », même si le serveur n a pas encore reçu l accusé', async () => {
  const voice = loadVoice(SESSION);
  voice.shownMessages = [B.id];
  saveVoice(SESSION, voice);
  const { io } = await messages();
  assert.ok(io.lines.includes('10:15 · pour toi'));
  assert.deepEqual(acks(), [C.id]);
});

test('aucun message : la commande le dit', async () => {
  list = [];
  const { io, code } = await messages();
  assert.equal(code, 0);
  assert.deepEqual(io.lines, ['Aucun message du formateur pour cette session.']);
});

test('un texte piégé est nettoyé et plié ; une entrée malformée est ignorée', async () => {
  list = [{ ...B, text: `\x1b[31m${'mot '.repeat(40)}` }, null, { id: 'x', text: 'y' }];
  const io = captureIo();
  io.columns = 40;
  assert.equal(await main(['messages'], io), 0);
  assert.ok(io.lines.length > 3);
  assert.ok(io.lines.every((l) => l.length <= 40 && !l.includes('\x1b')), io.lines.join('\n'));
});

test('sans réseau, ou serveur ancien : la commande le dit, sans rien inventer', async () => {
  const unreachable = 'Les messages ne sont pas joignables pour l’instant : ils ne sont pas gardés sur ce poste.';
  writeTestSession(tmp.dir, 'http://127.0.0.1:1');
  const offline = await messages();
  assert.equal(offline.code, 2, 'serveur injoignable : 2, comme les autres commandes');
  assert.deepEqual(offline.io.errors, [unreachable]);
  writeTestSession(tmp.dir, old.url);
  const ancient = await messages();
  assert.equal(ancient.code, 1);
  assert.deepEqual(ancient.io.errors, [unreachable]);
  assert.deepEqual(ancient.io.lines, []);
});

test('sans session rejointe : renvoie à lab join', async () => {
  rmSync(path.join(tmp.dir, 'session.json'), { force: true });
  const { io, code } = await messages();
  assert.equal(code, 3);
  assert.deepEqual(io.errors, ["lab messages demande une session : lance d'abord npx lab join"]);
});

test('l aide de la commande la mentionne', async () => {
  const io = captureIo();
  await main(['--help'], io);
  assert.ok(io.lines.join('\n').includes('lab messages'));
});
