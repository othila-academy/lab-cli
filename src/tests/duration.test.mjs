import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration } from '../duration.mjs';
import { main } from '../cli.mjs';
import { catalog } from '../labs.mjs';
import { formation } from '../config.mjs';
import { makeCourse } from '../test-helpers/course.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';

test('parseDuration : minutes, heures, heures et minutes', () => {
  for (const [text, minutes] of [['20 min', 20], ['20min', 20], ['45 minutes', 45], ['1 minute', 1], ['1 h', 60], ['1h', 60], ['2 heures', 120], ['1 heure', 60], ['1 h 30', 90], ['1h30', 90], ['1 H 30 MIN', 90], ['  1 h  05 ', 65], ['10 h', 600], ['20 mn', 20], ['45 mins', 45], ['1h30m', 90], ['1 h 30 mn', 90]]) {
    assert.equal(parseDuration(text), minutes, text);
  }
});

test('parseDuration : illisible ou hors bornes → null', () => {
  for (const text of ['une petite heure', '90', '0 min', '11 h', '601 min', '1 h 75', '1,5 h', 'environ 20 min', '20 min environ', '', null, undefined, 20]) {
    assert.equal(parseDuration(text), null, String(text));
  }
});

const step = (hints) => `export const checks = [{ id: 'k', label: 'k', run: async () => {} }];\nexport const hints = ${JSON.stringify(hints)};\n`;
const lab = (title, duration, hints = []) => ({
  'index.mjs': `export const title = ${JSON.stringify(title)};\nexport const steps = ['s'];\n${duration === undefined ? '' : `export const duration = ${JSON.stringify(duration)};\n`}`,
  's.mjs': step(hints)
});

let course;
let endpoint;
const saved = {};
before(async () => { endpoint = await startFakeEndpoint(); });
after(() => endpoint.close());
beforeEach(() => {
  course = makeCourse({ labs: { court: lab('Court', '20 min', ['a', 'b']), long: lab('Long', '1 h 30'), flou: lab('Flou', 'une petite heure', ['a', 'b', 'c']), nu: lab('Nu') } });
  for (const name of ['FORMATEUR_KEY', 'OTHILA_LAB_ROOT']) saved[name] = process.env[name];
  process.env.OTHILA_LAB_ROOT = course.root;
  endpoint.formations.length = 0;
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  course.cleanup();
});

const own = (labs) => labs.filter((l) => ['court', 'long', 'flou', 'nu'].includes(l.id));

test("catalog : duration en minutes et hints par étape ; un lab sans durée comprise n'a pas le champ", async () => {
  const { labs } = await catalog(formation());
  assert.deepEqual(own(labs).map((l) => [l.id, l.duration, l.steps[0].hints]), [['court', 20, 2], ['long', 90, 0], ['flou', undefined, 3], ['nu', undefined, 0]]);
  assert.equal('duration' in own(labs)[2], false);
  assert.equal('duration' in own(labs)[3], false);
});

test('catalog : texte de durée illisible → un avertissement nommant le lab ; un lab sans texte ne dit rien', async () => {
  const { warnings } = await catalog(formation());
  assert.deepEqual(warnings, ['flou : durée « une petite heure » non comprise, le lab est publié sans durée prévue (exemples : 20 min, 1 h 30)']);
});

test("publish : les avertissements s'affichent, la publication réussit et le corps porte duration et hints", async () => {
  process.env.FORMATEUR_KEY = 'cle-formateur-de-test-0123456789';
  const io = captureIo();
  assert.equal(await main(['catalog', '--publish', '--endpoint', endpoint.url], io), 0);
  assert.match(io.errors.join('\n'), /flou : durée « une petite heure » non comprise/);
  assert.match(io.lines.join('\n'), /formation cours-test publiée/);
  const sent = own(endpoint.formations[0].body.catalog);
  assert.deepEqual(sent.map((l) => [l.id, l.duration, l.steps[0].hints]), [['court', 20, 2], ['long', 90, 0], ['flou', undefined, 3], ['nu', undefined, 0]]);
  assert.equal('warnings' in endpoint.formations[0].body, false);
});

test('catalog --json ne rend pas warnings, et porte duration et hints', async () => {
  const io = captureIo();
  assert.equal(await main(['catalog', '--json'], io), 0);
  const json = JSON.parse(io.lines.join('\n'));
  assert.deepEqual(Object.keys(json), ['labs']);
  assert.equal(own(json.labs)[0].duration, 20);
});
