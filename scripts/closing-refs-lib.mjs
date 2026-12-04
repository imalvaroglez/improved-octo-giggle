// #694: detección pura de referencias de autocierre de GitHub.
// Integrar un PR de producto NO publica ni cierra la historia; los cierres
// prematuros de #665/#668 (PRs #676/#677 con "Closes") nacieron de confiar
// el cierre a la integración. La guardia detecta las variantes que GitHub
// admite y la CLI enseña la corrección que preserva el vínculo ("Refs #N").
//
// Formas que GitHub cierra (docs "Linking a pull request to an issue"):
//   close[sd]?/fix[es|ed]/resolve[sd]? seguido de:
//   #N · GH-#?N · owner/repo#N (mismo repositorio) · URL …/issues/N
//   y listas "Closes #1, #2 and #3" para la forma simple.
// Los bloques de código del cuerpo son inertes para GitHub: se retiran antes.

const KEYWORD = "(close[sd]?|fix(?:es|ed)?|resolve[sd]?)";
const QUALIFIED = "(?<owner>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#(?<qnum>\\d+)";
const ISSUE_URL =
  "https://github\\.com/(?<uowner>[A-Za-z0-9_.-]+)/(?<urepo>[A-Za-z0-9_.-]+)/issues/(?<unum>\\d+)";
const GH_FORM = "gh-#?(?<ghnum>\\d+)";
const BARE_FORM = "#(?<bnum>\\d+)";
// Orden importa: calificada y URL antes que GH antes que #N simple.
const REF = `(?:${QUALIFIED}|${ISSUE_URL}|${GH_FORM}|${BARE_FORM})`;
const CLOSER = new RegExp(`\\b${KEYWORD}[ \\t]*(${REF})`, "gi");
// Sticky: la lista "Closes #1, #2 and #3" sólo crece de forma CONTIGUA desde
// la primera referencia — un exec global tragaría cualquier "#N" posterior
// (p. ej. un "Refs #700" más abajo en el cuerpo).
const LIST_TAIL = /[ \t]*,?[ \t]*(?:and[ \t]+)?#(\d+)/y;

function stripInertMarkdown(text) {
  return String(text ?? "")
    .replace(/(```|~~~)[\s\S]*?\1/g, "") // bloques cercados: inertes para GitHub
    .replace(/`[^`\n]*`/g, ""); // código en línea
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
    // Lista "Closes #1, #2 and #3": sólo la forma simple #N continúa.
    if (match.groups.bnum !== undefined) {
      LIST_TAIL.lastIndex = match.index + match[0].length;
      let tail = LIST_TAIL.exec(text);
      while (tail !== null) {
        numbers.push(Number(tail[1]));
        LIST_TAIL.lastIndex = tail.index + tail[0].length;
        tail = LIST_TAIL.exec(text);
      }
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
  return `Corrige «${finding.snippet}»: usa «Refs ${refs}» — conserva el vínculo con la historia, no la cierra. Solo Release cierra tras acreditar versión y SHA servidos por producción (LOOPS.md).`;
}

/**
 * Reconciliación (#694): dado un lote de PRs integrados, ¿qué historias
 * cerraron por referencia y les falta evidencia de publicación?
 * `releaseFor` asigna a cada merge SHA el tag que lo sirve (o null).
 * Una publicación parcial deja la historia sospechosa: el merge no prueba
 * que producción sirva el alcance.
 */
export function buildAutoCloseReport({ repo, mergedPrs, issueStates, releaseFor }) {
  const suspected = [];
  const backed = [];
  for (const pr of mergedPrs) {
    const findings = findClosingRefs({
      repo,
      title: pr.title ?? "",
      body: pr.body ?? "",
      commits: pr.commits ?? [],
    });
    for (const number of [...new Set(findings.flatMap((f) => f.numbers))]) {
      if (issueStates[number] !== "closed") continue;
      const entry = {
        issue: number,
        pr: pr.number,
        mergedAt: pr.mergedAt,
        mergeSha: pr.mergeCommitSha,
        release: releaseFor[pr.mergeCommitSha] ?? null,
      };
      (entry.release === null ? suspected : backed).push(entry);
    }
  }
  return { suspected, backed };
}
