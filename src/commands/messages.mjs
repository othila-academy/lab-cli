import { loadSession } from '../config.mjs';
import { getJson } from '../http.mjs';
import { acknowledge, clean, isMessage, timeLabel, wrap } from '../messages.mjs';
import { createReporter } from '../reporter.mjs';
import { loadVoice, saveVoice } from '../voice.mjs';

const TO = { group: 'au groupe', direct: 'pour toi', 'help-reply': "réponse à ta demande d'aide" };
const UNREACHABLE = 'Les messages ne sont pas joignables pour l’instant : ils ne sont pas gardés sur ce poste.';
const MAX_WIDTH = 72;

// lab messages : relire les messages du formateur pour cette session, du plus ancien au plus récent. Ils ne sont
// pas gardés sur le poste : la commande interroge le serveur, marque ceux que l'apprenant n'avait pas encore vus,
// et les atteste aussitôt.
export async function run({ io }) {
  const config = loadSession();
  if (!config) {
    io.err("lab messages demande une session : lance d'abord npx lab join");
    return 3;
  }
  let res;
  try {
    res = await getJson(`${config.endpoint}/api/me/messages`, { headers: { authorization: `Bearer ${config.token}` }, timeoutMs: 5000 });
  } catch {
    io.err(UNREACHABLE);
    return 2; // serveur injoignable, comme les autres commandes
  }
  if (res.status === 401) {
    io.err('jeton refusé : relance `lab join`');
    return 1;
  }
  if (res.status !== 200 || !Array.isArray(res.json?.messages)) {
    io.err(UNREACHABLE); // serveur trop ancien, ou en panne
    return 1;
  }
  const list = res.json.messages.filter(isMessage);
  if (list.length === 0) {
    io.out('Aucun message du formateur pour cette session.');
    return 0;
  }

  const voice = loadVoice(config.session);
  const reporter = createReporter({ config });
  const width = Math.max(20, Math.min(Number(io.columns ?? process.stdout.columns) || 80, MAX_WIDTH));
  list.forEach((message, index) => {
    // Nouveau : ni ce poste ni le serveur ne le tenaient pour affiché.
    const seenHere = voice.shownMessages.includes(message.id);
    const fresh = !seenHere && !message.displayedAt;
    if (index > 0) io.out('');
    io.out(`${timeLabel(message.at)} · ${TO[message.kind] ?? TO.group}${fresh ? ' · nouveau' : ''}`);
    for (const line of wrap(clean(message.text), width - 2)) io.out(`  ${line}`.trimEnd());
    if (fresh) acknowledge(config, voice, reporter, message.id);
    else if (!seenHere) voice.shownMessages.push(message.id); // affiché ailleurs (autre poste, page) : rien à attester
  });
  saveVoice(config.session, voice);
  await reporter.flush(); // l'accusé part tout de suite ; hors ligne, il reste dans la boîte d'envoi
  return 0;
}
