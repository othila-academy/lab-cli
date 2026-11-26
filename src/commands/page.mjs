import { loadSession } from '../config.mjs';
import { openBrowser } from '../browser.mjs';
import { postJson } from '../http.mjs';

// lab page : ouvrir sa page dans le navigateur. Le serveur donne un lien à usage unique, valable dix minutes ;
// son secret voyage dans le fragment de l'adresse, que le navigateur n'envoie à aucun serveur.
export async function run({ io, deps = {} }) {
  const open = deps.open ?? openBrowser;
  const config = loadSession();
  if (!config) {
    io.err("lab page demande une session : lance d'abord npx lab join");
    return 3;
  }
  let res;
  try {
    res = await postJson(`${config.endpoint}/api/page/links`, {}, { headers: { authorization: `Bearer ${config.token}` }, timeoutMs: 5000 });
  } catch (error) {
    io.err(`impossible de joindre ${config.endpoint} : ${error.message}`);
    return 2;
  }
  if (res.status === 404) {
    io.err("ce serveur ne propose pas encore la page de l'apprenant");
    return 1;
  }
  if (res.status === 401) {
    io.err('jeton refusé : relance npx lab join');
    return 1;
  }
  if (res.status === 410) {
    // La session est clôturée depuis plus de sept jours : la page n'affiche plus rien.
    io.err("session terminée : ta page n'est plus disponible");
    return 1;
  }
  if (res.status !== 201 || typeof res.json?.path !== 'string' || typeof res.json?.secret !== 'string') {
    io.err(`page refusée (HTTP ${res.status})`);
    return 1;
  }
  const url = `${config.endpoint}${res.json.path}#${res.json.secret}`;
  if (await open(url)) {
    io.out("✔ Ta page s'ouvre dans le navigateur.");
    io.out("Si rien ne s'ouvre, copie ce lien :");
  } else {
    io.out('Ouvre ce lien dans ton navigateur :');
  }
  io.out(`  ${url}`);
  io.out('Le lien est valable 10 minutes, une seule fois.');
  return 0;
}
