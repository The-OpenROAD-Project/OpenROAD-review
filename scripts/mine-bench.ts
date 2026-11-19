// mine-bench.ts - mine bug-introducing/bug-fixing commit pairs from an OpenROAD clone.
//
//   bun scripts/mine-bench.ts --repo <OpenROAD clone> [--since 2025-05-01] [--out candidates.json]
//
// For every non-merge commit on master whose subject looks like a product bug fix, the
// removed/changed source lines are blamed at <fix>^ (one `git blame -w -M -C` per file,
// one -L range per hunk). The commit owning most of those lines, ignoring
// format/rename/clang-tidy commits, is the likely introducer. A candidate is kept when
// the introducer is <= 180 days before the fix and changed < 2000 source lines.
// The output is a shortlist for manual confirmation, not ground truth.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name: string, dflt: string): string => {
  const i = args.indexOf(`--${name}`);
  return (i >= 0 ? args[i + 1] : undefined) ?? dflt;
};
const repo = opt("repo", "");
if (!repo) {
  console.error("usage: bun scripts/mine-bench.ts --repo <path> [--since DATE] [--out FILE]");
  process.exit(2);
}
const since = opt("since", "2025-05-01");
const out = opt("out", "candidates.json");
const MAX_DAYS = 180;
const MAX_INTRO_LINES = 2000;
const MAX_FILES = 12; // skip sweeping fixes
const CONCURRENCY = 8;

function git(...a: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", ["-C", repo, ...a], { encoding: "utf8", maxBuffer: 1 << 28 }, (err, stdout) =>
      resolve(err ? "" : stdout),
    );
  });
}

const FIX = /\b(fix(es|ed)?|bug|crash(es)?|segfault|seg ?fault|leak|overflow|race|nondetermin\w*|non-determin\w*|wrong|incorrect|use-after-free|out[ -]of[ -]bounds|null ?ptr|nullptr|dangling|stale|invalid|uninitiali[sz]ed)\b/i;
const NOISE = /clang-tidy|tidy|lint|format|include|typo|golden|\bok\b|\bci\b|bazel|cmake|\bdocs?\b|readme|\bgui\b|\bweb\b|\btests?\b|unit ?test|regression|gitignore|spelling|warning/i;
const BLAME_NOISE = /format|clang-tidy|tidy|rename|reformat|^Merge |include|namespace|license/i;
const SRC = /\.(cc|cpp|h|hh|hpp|c)$/;

const logOut = await git("log", "--no-merges", `--since=${since}`, "--format=%H%x09%ct%x09%s", "master");
const log = logOut.split("\n").filter(Boolean).map((l) => {
  const [sha = "", ct = "0", ...s] = l.split("\t");
  return { sha, ct: Number(ct), subject: s.join("\t") };
});
const fixes = log.filter((c) => FIX.test(c.subject) && !NOISE.test(c.subject));
console.error(`${log.length} commits, ${fixes.length} fix-like`);

const infoCache = new Map<string, Promise<{ subject: string; ct: number }>>();
function info(sha: string) {
  let v = infoCache.get(sha);
  if (!v) {
    v = git("show", "-s", "--format=%ct%x09%s", sha).then((o) => {
      const [ct = "0", ...s] = o.trim().split("\t");
      return { ct: Number(ct), subject: s.join("\t") };
    });
    infoCache.set(sha, v);
  }
  return v;
}

async function introSize(sha: string): Promise<number> {
  const stat = await git("show", "--numstat", "--format=", sha, "--", "*.cc", "*.cpp", "*.h", "*.hh", "*.hpp", "*.c");
  let size = 0;
  for (const l of stat.split("\n")) {
    const [ad = "", de = "0"] = l.split("\t");
    if (/^\d+$/.test(ad)) size += Number(ad) + Number(de);
  }
  return size;
}

async function analyse(fix: { sha: string; ct: number; subject: string }) {
  // removed/changed hunks per source file
  const diff = await git("diff", "-U0", `${fix.sha}^`, fix.sha);
  const byFile = new Map<string, string[]>();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("--- ")) file = line.slice(4).replace(/^a\//, "");
    else if (line.startsWith("@@") && file && file !== "/dev/null") {
      const m = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      if (n > 0 && SRC.test(file) && !/(^|\/)test\//.test(file)) {
        const r = byFile.get(file) ?? [];
        r.push(`${start},${start + n - 1}`);
        byFile.set(file, r);
      }
    }
  }
  if (!byFile.size || byFile.size > MAX_FILES) return;
  const counts = new Map<string, number>();
  let total = 0;
  for (const [f, ranges] of byFile) {
    const bl = await git("blame", "-w", "-M", "-C", "--porcelain", ...ranges.flatMap((r) => ["-L", r]), `${fix.sha}^`, "--", f);
    for (const m of bl.matchAll(/^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/gm)) {
      const sha = m[1] ?? "";
      total++;
      if (BLAME_NOISE.test((await info(sha)).subject)) continue;
      counts.set(sha, (counts.get(sha) ?? 0) + 1);
    }
  }
  const top = [...counts.entries()].sort((x, y) => y[1] - x[1])[0];
  if (!top || !total) return;
  const [intro, n] = top;
  const iinfo = await info(intro);
  const days = Math.round((fix.ct - iinfo.ct) / 86400);
  if (days < 0 || days > MAX_DAYS) return;
  const size = await introSize(intro);
  if (size >= MAX_INTRO_LINES) return;
  const firstFile = [...byFile.keys()][0] ?? "";
  const mod = /openroad\/([^/]+)\//.exec(firstFile) ?? /^src\/([^/]+)\//.exec(firstFile);
  return {
    fix: fix.sha, fix_subject: fix.subject, introducer: intro, introducer_subject: iinfo.subject,
    module: mod?.[1] ?? "?", blamed_share: +(n / total).toFixed(2), days_apart: days, introducer_size: size,
  };
}

// bounded-concurrency work queue
const candidates: NonNullable<Awaited<ReturnType<typeof analyse>>>[] = [];
let next = 0;
let done = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < fixes.length) {
      const fix = fixes[next++];
      if (!fix) break;
      const c = await analyse(fix);
      if (c) candidates.push(c);
      if (++done % 100 === 0) console.error(`${done}/${fixes.length}`);
    }
  }),
);
writeFileSync(out, JSON.stringify(candidates, null, 2));
console.error(`wrote ${candidates.length} candidates to ${out}`);
