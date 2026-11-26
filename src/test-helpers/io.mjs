// Entrées/sorties capturées : les commandes écrivent dans `lines`, les questions reçoivent `answers` dans l'ordre.
export function captureIo(answers = [], { isTTY = false } = {}) {
  const lines = [];
  const errors = [];
  return {
    out: (line) => lines.push(String(line)),
    err: (line) => errors.push(String(line)),
    isTTY,
    question: async () => answers.shift() ?? '',
    lines,
    errors
  };
}
