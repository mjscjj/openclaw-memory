import fs from 'node:fs/promises';
import path from 'node:path';

function parseArgs(argv) {
  const opts = {
    agentsRoot: '/root/.openclaw-scheme-b-lab/agents',
    maxAgeSeconds: 600,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--agents-root' && argv[i + 1]) {
      opts.agentsRoot = argv[i + 1];
      i += 1;
    } else if (arg === '--max-age-seconds' && argv[i + 1]) {
      opts.maxAgeSeconds = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    }
  }

  return opts;
}

function candidateSessionFiles(entry, sessionsDir) {
  const out = new Set();
  if (!entry || typeof entry !== 'object') return out;

  if (typeof entry.sessionFile === 'string' && entry.sessionFile.trim()) {
    const raw = entry.sessionFile.trim();
    if (path.isAbsolute(raw)) out.add(path.resolve(raw));
    out.add(path.resolve(sessionsDir, raw));
    out.add(path.resolve(sessionsDir, path.basename(raw)));
  }

  if (typeof entry.sessionId === 'string' && entry.sessionId.trim()) {
    out.add(path.resolve(sessionsDir, `${entry.sessionId.trim()}.jsonl`));
  }

  return out;
}

async function loadReferencedTranscripts(agentDir) {
  const sessionsDir = path.join(agentDir, 'sessions');
  const storeFile = path.join(sessionsDir, 'sessions.json');
  const referenced = new Set();

  try {
    const raw = await fs.readFile(storeFile, 'utf8');
    const store = JSON.parse(raw);
    for (const entry of Object.values(store ?? {})) {
      for (const candidate of candidateSessionFiles(entry, sessionsDir)) referenced.add(candidate);
    }
  } catch {
    // missing or malformed sessions.json -> treat as no references
  }

  return { sessionsDir, referenced };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const thresholdMs = opts.maxAgeSeconds * 1000;
  const now = Date.now();
  const report = [];

  const agentNames = await fs.readdir(opts.agentsRoot).catch(() => []);
  for (const agentName of agentNames) {
    const agentDir = path.join(opts.agentsRoot, agentName);
    const stat = await fs.stat(agentDir).catch(() => null);
    if (!stat?.isDirectory()) continue;

    const { sessionsDir, referenced } = await loadReferencedTranscripts(agentDir);
    const files = await fs.readdir(sessionsDir).catch(() => []);
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const fullPath = path.resolve(sessionsDir, file);
      if (referenced.has(fullPath)) continue;
      const fileStat = await fs.stat(fullPath).catch(() => null);
      if (!fileStat?.isFile()) continue;
      const ageSeconds = Math.floor((now - fileStat.mtimeMs) / 1000);
      if (ageSeconds < opts.maxAgeSeconds) continue;

      report.push({ agent: agentName, file: fullPath, ageSeconds, action: opts.dryRun ? 'would-delete' : 'deleted' });
      if (!opts.dryRun) {
        await fs.rm(fullPath, { force: true });
      }
    }
  }

  console.log(JSON.stringify({
    agentsRoot: opts.agentsRoot,
    maxAgeSeconds: opts.maxAgeSeconds,
    dryRun: opts.dryRun,
    deletedCount: report.length,
    files: report,
  }, null, 2));
}

await main();
