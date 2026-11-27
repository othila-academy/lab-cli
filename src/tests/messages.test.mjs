import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { clean, messageHeader, showPushed, wrap } from '../messages.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { startFakeGraphql } from '../test-helpers/fake-graphql.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

const SESSION = 'GQL-TEST';
const ID1 = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
const ID2 = '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a';
const now = new Date();
const today = (h, m) => new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m).toISOString();
const group = { id: ID1, at: today(10, 42), kind: 'group', text: 'Reprise à 11 h.' };
const direct = { id: ID2, at: today(10, 15), kind: 'direct', text: 'Regarde ton .env' };

let endpoint;
let graphql;
let tmp;
let learner;
let sticky;
const acked = new Set();
before(async () => {
  // Comme le vrai serveur : un message accusé n'est plus poussé (sauf si un test fige la réponse avec sticky).
  endpoint = await startFakeEndpoint({
    learner: (events) => {
      for (const e of events) if (e.type === 'message.displayed') acked.add(e.payload.messageId);
      if (!learner || !Array.isArray(learner.messages) || sticky) return learner;
      return { ...learner, messages: learner.messages.filter((m) => !acked.has(m?.id)) };
    }
  });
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
  acked.clear();
  sticky = false;
  learner = { feedbackEnabled: false, help: null, messages: [], feedbackRequestedAt: null };
});
afterEach(() => tmp.cleanup());

const run = async (argv, io = captureIo()) => {
  const code = await main(argv, io);
  return { io, code };
};
const check = (...extra) => run(['check', 'demo', 'one', '--url', graphql.url, '--answer', '2', ...extra]);
// Le code de sortie de ce même check quand le serveur ne dit rien : un message ne doit pas le changer.
const plainCode = async () => (await check('--no-report')).code;
const displayed = () => endpoint.batches.flatMap((b) => b.events).filter((e) => e.type === 'message.displayed');

test('clean : les caractères de contrôle partent, les sauts de ligne et les accents restent', () => {
  assert.equal(clean('\x1b[31mRouge\x1b[0m et \x07cloche\r\nété\tfin'), '[31mRouge[0m et cloche\nété fin');
  assert.equal(clean('ligne 1\nligne 2'), 'ligne 1\nligne 2');
  assert.equal(clean(42), '');
});

test('wrap : coupe aux espaces, garde les lignes de l auteur, coupe net un mot trop long', () => {
  assert.deepEqual(wrap('Reprise à 11 h. La consigne de l étape 2 de Pagination est corrigée.', 40), ['Reprise à 11 h. La consigne de l étape 2', 'de Pagination est corrigée.']);
  assert.deepEqual(wrap('un\n\ndeux', 40), ['un', '', 'deux']);
  const long = wrap('x'.repeat(95), 40);
  assert.deepEqual(long.map((l) => l.length), [40, 40, 15]);
  assert.ok(wrap('a '.repeat(300), 10).every((l) => l.length <= 10));
});

test('messageHeader : l origine et l heure ; la veille et les jours d avant portent leur jour', () => {
  assert.equal(messageHeader(group, now), 'Message du formateur · 10:42');
  assert.equal(messageHeader(direct, now), 'Message du formateur, pour toi · 10:15');
  assert.equal(messageHeader({ ...group, kind: 'help-reply' }, now), "Réponse à ta demande d'aide · 10:42");
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 16, 50);
  assert.equal(messageHeader({ ...group, at: yesterday.toISOString() }, now), 'Message du formateur · hier 16:50');
  assert.match(messageHeader({ ...group, at: new Date(2026, 0, 5, 9, 5).toISOString() }, new Date(2026, 5, 1)), /^Message du formateur · 05\/01 09:05$/);
});

test('un message poussé s affiche à la fin de la commande, avant la ligne d état de l envoi, dans son bloc', async () => {
  learner.messages = [group];
  const { io, code } = await check();
  assert.equal(code, await plainCode());
  const at = io.lines.indexOf('┃ Message du formateur · 10:42');
  assert.ok(at > 0, io.lines.join('\n'));
  assert.equal(io.lines[at - 1], '');
  assert.equal(io.lines[at + 1], '┃ Reprise à 11 h.');
  assert.equal(io.lines[at + 2], 'Pour le relire : lab messages');
  assert.ok(io.lines.findIndex((l) => /transmis|envoy|remont/i.test(l)) > at, 'la ligne d état vient après');
});

test('il ne s affiche qu une fois, même si le serveur le représente ; l accusé part à la commande suivante', async () => {
  learner.messages = [group];
  await check();
  assert.deepEqual(displayed(), [], 'l accusé attend dans la boîte d envoi');
  const again = await check();
  assert.ok(!again.io.lines.some((l) => l.includes('Message du formateur')));
  const [ack] = displayed();
  assert.deepEqual({ type: ack.type, lab: ack.lab, step: ack.step, payload: ack.payload }, { type: 'message.displayed', lab: null, step: null, payload: { messageId: ID1 } });
  await check();
  assert.equal(displayed().length, 1, 'un seul accusé par message');
});

test('accusé perdu (boîte d envoi effacée) : le message ne se réaffiche pas, mais il est accusé à nouveau', async () => {
  learner.messages = [group];
  await check();
  rmSync(path.join(tmp.dir, 'outbox.jsonl'), { force: true });
  const again = await check();
  assert.ok(!again.io.lines.some((l) => l.includes('Message du formateur')), 'pas deux fois à l écran');
  assert.deepEqual(displayed(), []);
  await check();
  assert.deepEqual(displayed().map((e) => e.payload.messageId), [ID1], 'le compteur du formateur finit par dire vrai');
  await check();
  assert.equal(displayed().length, 1, 'et une fois accusé, plus rien ne part');
});

test('clean retire aussi les marques d écriture bidirectionnelle et les caractères invisibles, pas les émojis composés', () => {
  const rlo = String.fromCharCode(0x202e);
  const lri = String.fromCharCode(0x2066);
  const zwsp = String.fromCharCode(0x200b);
  const bom = String.fromCharCode(0xfeff);
  assert.equal(clean(`a${rlo}b${lri}c${zwsp}d${bom}e`), 'abcde');
  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469); // le liant de largeur nulle d'un émoji composé reste
  assert.equal(clean(family), family);
});

test('deux messages : deux blocs, du plus ancien au plus récent, une seule ligne « Pour le relire »', async () => {
  learner.messages = [direct, group];
  const { io } = await check();
  const headers = io.lines.filter((l) => l.startsWith('┃ Message du formateur'));
  assert.deepEqual(headers, ['┃ Message du formateur, pour toi · 10:15', '┃ Message du formateur · 10:42']);
  assert.equal(io.lines.filter((l) => l === 'Pour le relire : lab messages').length, 1);
  await check();
  assert.deepEqual(displayed().map((e) => e.payload.messageId), [ID2, ID1]);
});

test('un texte piégé ne casse ni le terminal ni la commande : contrôle retiré, plié à la largeur', async () => {
  learner.messages = [{ ...group, text: `\x1b[2J\x1b[31m${'mot '.repeat(60)}\n${'x'.repeat(200)}` }];
  const io = captureIo();
  io.columns = 40;
  const { code } = await run(['check', 'demo', 'one', '--url', graphql.url, '--answer', '2'], io);
  assert.equal(code, await plainCode());
  const block = io.lines.filter((l) => l.startsWith('┃'));
  assert.ok(block.length > 5);
  assert.ok(block.every((l) => l.length <= 40 && !l.includes('\x1b')), block.join('\n'));
});

test('serveur ancien, réponse malformée ou vide : rien ne s affiche, rien ne casse', async () => {
  for (const shape of [{ feedbackEnabled: false, help: null }, { messages: 'non' }, { messages: [null, 42, { id: 7 }, { id: ID1, text: 12 }, { id: 'pas-un-uuid', text: 'x', kind: 'group', at: 'hier' }] }, null]) {
    learner = shape;
    const { io, code } = await check();
    assert.equal(code, await plainCode());
    assert.ok(!io.lines.some((l) => l.startsWith('┃')), JSON.stringify(shape));
  }
  assert.deepEqual(displayed(), []);
});

test('--json : la sortie reste du JSON, rien n est affiché ni accusé ; --no-report : rien non plus', async () => {
  learner.messages = [group];
  const json = await check('--json');
  assert.doesNotThrow(() => JSON.parse(json.io.lines.join('\n')));
  const silent = await check('--no-report');
  assert.ok(!silent.io.lines.some((l) => l.startsWith('┃')));
  assert.deepEqual(loadVoice(SESSION).shownMessages, []);
  const { io } = await check();
  assert.ok(io.lines.includes('┃ Message du formateur · 10:42'), 'il s affiche à la première commande ordinaire');
});

test('hors ligne : rien ne s affiche, la commande garde son code', async () => {
  writeTestSession(tmp.dir, 'http://127.0.0.1:1');
  const { io, code } = await check();
  assert.equal(code, await plainCode());
  assert.ok(!io.lines.some((l) => l.startsWith('┃')));
});

test('ce que le poste a affiché est rangé par session', async () => {
  learner.messages = [group];
  await check();
  assert.deepEqual(loadVoice(SESSION).shownMessages, [ID1]);
  assert.deepEqual(loadVoice('AUTRE').shownMessages, []);
});

test('une réponse à la demande d aide remplace la ligne « Le formateur a vu ta demande »', async () => {
  const voice = loadVoice(SESSION);
  voice.help = { requestedAt: today(10, 30), lab: 'demo', step: 'one', ackShownAt: null };
  saveVoice(SESSION, voice);
  learner = { feedbackEnabled: false, help: { state: 'acknowledged', requestedAt: today(10, 30), acknowledgedAt: today(10, 36) }, messages: [{ id: ID1, at: today(10, 36), kind: 'help-reply', text: 'Compare ton total à first.' }] };
  const { io } = await check();
  assert.ok(io.lines.includes("┃ Réponse à ta demande d'aide · 10:36"));
  assert.ok(!io.lines.some((l) => l.includes('Le formateur a vu ta demande')));
  const next = await check();
  assert.ok(!next.io.lines.some((l) => l.includes('Le formateur a vu ta demande')), 'et elle ne revient pas ensuite');
});

test('hint, submit, env, start, aide et join affichent le message eux aussi', async (t) => {
  const commands = [['hint', 'demo', 'one', '--yes'], ['submit', 'demo', 'one', '--text', 'parce que'], ['env'], ['start', 'demo'], ['aide', 'je bloque'], ['join', '--session', SESSION, '--email', 'a@x.fr', '--name', 'Ada', '--endpoint', endpoint.url]];
  // lab join pose un .gitignore à la racine du cours : ici celle des fixtures, qu'on laisse comme on l'a trouvée.
  t.after(() => rmSync(fileURLToPath(new URL('../fixtures/cours/.othila-lab/.gitignore', import.meta.url)), { force: true }));
  for (const argv of commands) {
    const voice = loadVoice(SESSION);
    voice.shownMessages = [];
    saveVoice(SESSION, voice);
    acked.clear();
    rmSync(path.join(tmp.dir, 'outbox.jsonl'), { force: true }); // l'accusé de la commande précédente ne part pas avec celle-ci
    // lab aide attend que le serveur confirme sa demande ouverte.
    const help = argv[0] === 'aide' ? { state: 'pending', requestedAt: new Date().toISOString(), acknowledgedAt: null } : null;
    learner = { feedbackEnabled: false, help, messages: [group], feedbackRequestedAt: null };
    const { io } = await run(argv);
    assert.ok(io.lines.includes('┃ Message du formateur · 10:42'), `${argv[0]} : ${io.lines.join(' | ')}`);
  }
});

test('showPushed ne lève jamais, même sans session', () => {
  assert.equal(showPushed(captureIo(), null, { messages: [group] }), 0);
  assert.equal(showPushed(captureIo(), { session: SESSION }, undefined), 0);
});
