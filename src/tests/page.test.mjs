import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../commands/page.mjs';
import { main } from '../cli.mjs';
import { startFakeEndpoint } from '../test-helpers/fake-endpoint.mjs';
import { captureIo } from '../test-helpers/io.mjs';
import { tempLabDir, writeTestSession } from '../test-helpers/tmp.mjs';

let endpoint;
let tmp;
before(async () => { endpoint = await startFakeEndpoint({ pageLink: {} }); });
after(() => endpoint.close());
beforeEach(() => {
  tmp = tempLabDir();
  writeTestSession(tmp.dir, endpoint.url);
  endpoint.pageLinks.length = 0;
});
afterEach(() => tmp.cleanup());

const opener = (works = true) => {
  const opened = [];
  return { opened, deps: { open: async (url) => { opened.push(url); return works; } } };
};

test("demande un lien avec le jeton, l'ouvre, et affiche le lien de secours", async () => {
  const io = captureIo();
  const { opened, deps } = opener();
  assert.equal(await run({ io, deps }), 0);
  assert.deepEqual(opened, [`${endpoint.url}/moi#secret-de-page`]);
  assert.deepEqual(endpoint.pageLinks, ['Bearer jeton-de-test']);
  assert.deepEqual(io.lines, ["✔ Ta page s'ouvre dans le navigateur.", "Si rien ne s'ouvre, copie ce lien :", `  ${endpoint.url}/moi#secret-de-page`, 'Le lien est valable 10 minutes, une seule fois.']);
});

test('navigateur impossible à ouvrir : donne le lien à ouvrir, code 0', async () => {
  const io = captureIo();
  assert.equal(await run({ io, deps: opener(false).deps }), 0);
  assert.deepEqual(io.lines, ['Ouvre ce lien dans ton navigateur :', `  ${endpoint.url}/moi#secret-de-page`, 'Le lien est valable 10 minutes, une seule fois.']);
});

test("le secret n'apparaît que dans le fragment de l'adresse", async () => {
  const { opened, deps } = opener();
  await run({ io: captureIo(), deps });
  const url = new URL(opened[0]);
  assert.equal(url.pathname, '/moi');
  assert.equal(url.search, '');
  assert.equal(url.hash, '#secret-de-page');
});

test('sans session : code 3, rien demandé', async () => {
  const other = tempLabDir();
  try {
    const io = captureIo();
    const { opened, deps } = opener();
    assert.equal(await run({ io, deps }), 3);
    assert.equal(io.errors[0], "lab page demande une session : lance d'abord npx lab join");
    assert.deepEqual(opened, []);
    assert.deepEqual(endpoint.pageLinks, []);
  } finally {
    other.cleanup();
  }
});

test('serveur injoignable : code 2', async () => {
  writeTestSession(tmp.dir, 'http://127.0.0.1:1');
  const io = captureIo();
  const { opened, deps } = opener();
  assert.equal(await run({ io, deps }), 2);
  assert.match(io.errors[0], /^impossible de joindre http:\/\/127\.0\.0\.1:1 : /);
  assert.deepEqual(opened, []);
});

test('serveur ancien (404), jeton refusé (401), autre refus : code 1 et la raison', async () => {
  for (const [options, message] of [
    [{}, "ce serveur ne propose pas encore la page de l'apprenant"],
    [{ pageLink: { status: 401 } }, 'jeton refusé : relance npx lab join'],
    [{ pageLink: { status: 410 } }, "session terminée : ta page n'est plus disponible"],
    [{ pageLink: { status: 500 } }, 'page refusée (HTTP 500)']
  ]) {
    const other = await startFakeEndpoint(options);
    try {
      writeTestSession(tmp.dir, other.url);
      const io = captureIo();
      const { opened, deps } = opener();
      assert.equal(await run({ io, deps }), 1);
      assert.equal(io.errors[0], message);
      assert.deepEqual(opened, []);
    } finally {
      await other.close();
    }
  }
});

test("une réponse 201 sans secret n'ouvre rien", async () => {
  const other = await startFakeEndpoint({ pageLink: { body: { secret: undefined } } });
  try {
    writeTestSession(tmp.dir, other.url);
    const io = captureIo();
    const { opened, deps } = opener();
    assert.equal(await run({ io, deps }), 1);
    assert.deepEqual(opened, []);
  } finally {
    await other.close();
  }
});

test('lab page est une commande de la CLI', async () => {
  const other = tempLabDir();
  try {
    assert.equal(await main(['page'], captureIo()), 3); // sans session
  } finally {
    other.cleanup();
  }
});
