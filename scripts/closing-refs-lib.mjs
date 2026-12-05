// #694: detección pura de referencias de autocierre de GitHub.
// Integrar un PR de producto NO publica ni cierra la historia; los cierres
// prematuros de #665/#668 (PRs #676/#677 con "Closes") nacieron de confiar
// el cierre a la integración. La guardia detecta las variantes que GitHub
// admite y la CLI enseña la corrección que preserva el vínculo ("Refs #N").
//
// Formas que GitHub cierra (docs "Linking a pull request to an issue" +
// fixture verificado en este repo, PR efímero #720 con
// closingIssuesReferences):
//   close[sd]?/fix[es|ed]/resolve[sd]? con ":" opcional, seguido de:
//   #N · GH-#?N · owner/repo#N (mismo repositorio) · URL …/issues/N
//   y listas "Closes #1, #2 and #3" para la forma simple.
// Verificado en fixture: el bloque cercado y el código en línea NO cierran
// (se retiran antes); un salto de línea entre palabra y referencia NO cierra.
// NBSP se trata como separador válido por fail-closed (comportamiento no
// verificado de GitHub; sobredetectar sólo cambia la sugerencia a "Refs").

const KEYWORD = "(close[sd]?|fix(?:es|ed)?|resolve[sd]?)";
const SEP = ":?[ \\t\\u00A0]*";
const QUALIFIED = "(?<owner>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#(?<qnum>\\d+)";
const ISSUE_URL =
  "https://github\\.com/(?<uowner>[A-Za-z0-9_.-]+)/(?<urepo>[A-Za-z0-9_.-]+)/issues/(?<unum>\\d+)";
const GH_FORM = "gh-#?(?<ghnum>\\d+)";
const BARE_FORM = "#(?<bnum>\\d+)";
// Orden importa: calificada y URL antes que GH antes que #N simple.
const REF = `(?:${QUALIFIED}|${ISSUE_URL}|${GH_FORM}|${BARE_FORM})`;
const CLOSER = new RegExp(`\\b${KEYWORD}${SEP}(${REF})`, "gi");
// Sticky: la lista "Closes #1, #2 and #3" sólo crece de forma CONTIGUA desde
// la primera referencia — un exec global tragaría cualquier "#N" posterior
// (p. ej. un "Refs #700" más abajo en el cuerpo). También corre tras una
// primera referencia calificada ("Closes otra/cosa#5, #6" cierra #6).
const LIST_TAIL = /[ \t\u00A0]*,?[ \t\u00A0]*(?:and[ \t\u00A0]+)?#(\d+)/y;

function stripInertMarkdown(text) {
  return String(text ?? "")
    .replace(/(```|~~~)[\s\S]*?\1/g, "") // bloques cercados: NO cierran (fixture #720)
    .replace(/`[^`\n]*`/g, ""); // código en línea: NO cierra (fixture #720)
}

function sameRepo(owner, repo) {
  return `${owner}`.toLowerCase() === repo.toLowerCase();
}

function applicableNumber(match, repo) {
  const g = match.groups ?? {};
  if (g.owner !== undefined) return sameRepo(g.owner, repo) ? Number(g.qnum) : null;
  if (g.uowner !== undefined) {
    return sameRepo(`${g.uowner}/${g.urepo}`, repo) ? Number(g.unum) : null;
  }
  if (g.ghnum !== undefined) return Number(g.ghnum);
  return Number(g.bnum);
}

/** Todos los cierres de un texto: [{keyword, numbers, snippet}] (ya depurado). */
export function allClosingRefsInText(rawText, repo) {
  const text = stripInertMarkdown(rawText);
  const hits = [];
  for (const match of text.matchAll(CLOSER)) {
    const first = applicableNumber(match, repo);
    const numbers = [];
    if (first !== null) numbers.push(first);
    // Lista contigua "Closes #1, #2 and #3" (también tras una calificada).
    LIST_TAIL.lastIndex = match.index + match[0].length;
    let tail = LIST_TAIL.exec(text);
    while (tail !== null) {
      numbers.push(Number(tail[1]));
      LIST_TAIL.lastIndex = tail.index + tail[0].length;
      tail = LIST_TAIL.exec(text);
    }
    if (numbers.length === 0) continue;
    hits.push({
      keyword: match[1],
      numbers: [...new Set(numbers)],
      snippet: match[0].replace(/\s+/g, " ").trim(),
    });
  }
  return hits;
}

/** Primer cierre del texto (contrato cómodo para un solo texto). */
export function closingRefsInText(text, repo) {
  const [first] = allClosingRefsInText(text, repo);
  return first ?? { numbers: [] };
}

/** Hallazgos por fuente: título, cuerpo y mensajes de commit del PR. */
export function findClosingRefs({ repo, title = "", body = "", commits = [] }) {
  const findings = [];
  const push = (source, hits) => {
    if (hits.length === 0) return;
    findings.push({
      source,
      keyword: hits[0].keyword,
      numbers: [...new Set(hits.flatMap((h) => h.numbers))].sort((a, b) => a - b),
      snippet: hits[0].snippet,
    });
  };
  push("título del PR", allClosingRefsInText(title, repo));
  push("cuerpo del PR", allClosingRefsInText(body, repo));
  for (const commit of commits) {
    const sha = String(commit.sha ?? "").slice(0, 8);
    push(`commit "${sha}"`, allClosingRefsInText(commit.message ?? "", repo));
  }
  return findings;
}

/** Cómo corregir el hallazgo preservando el vínculo. */
export function fixSuggestion(finding) {
  const refs = finding.numbers.map((n) => `#${n}`).join(", ");
  return `Corrige «${finding.snippet}»: usa «Refs ${refs}» — conserva el vínculo con la historia, no la cierra. Si el cierre fue accidental, restaura el Status anterior del Project #1; si se desconoce, usa En progreso. Solo Release cierra tras acreditar versión y SHA servidos por producción (LOOPS.md).`;
}

/**
 * Reconciliación (#694): dadas historias cerradas por PR (fuente autoritativa
 * `closedByPullRequestsReferences` de GitHub, no el cuerpo vigente), ¿cuáles
 * no tienen un release que sirva su merge? Una publicación parcial deja la
 * historia sospechosa: el merge no prueba que producción sirva el alcance.
 */
export function classifyClosures({ closures, releaseFor }) {
  const suspected = [];
  const backed = [];
  for (const closure of closures) {
    const entry = {
      issue: closure.issue,
      pr: closure.pr,
      mergedAt: closure.mergedAt,
      mergeSha: closure.mergeSha,
      release: releaseFor[closure.mergeSha] ?? null,
    };
    (entry.release === null ? suspected : backed).push(entry);
  }
  return { suspected, backed };
}
