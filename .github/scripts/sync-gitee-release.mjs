#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GITEE_TOKEN = (process.env.GITEE_TOKEN || '').trim();
if (!GITEE_TOKEN) {
  console.log('GITEE_TOKEN not set; skipping Gitee release sync.');
  process.exit(0);
}

const RELEASE_TAG = (process.env.RELEASE_TAG || '').trim();
const OUT_DIR = path.resolve(process.cwd(), (process.env.OUT_DIR || '').trim() || 'release-assets');
const GITEE_REPO = (process.env.GITEE_REPO || 'saylex-downloads').trim();
const GITEE_API = 'https://gitee.com/api/v5';
const REQUEST_TIMEOUT_MS = 40_000;
const MAX_API_ATTEMPTS = 4;
const MAX_PUSH_ATTEMPTS = 3;

if (!RELEASE_TAG) {
  throw new Error('RELEASE_TAG environment variable is required.');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitize(text) {
  const s = String(text || '');
  return s
    .split(GITEE_TOKEN).join('***')
    .split(encodeURIComponent(GITEE_TOKEN)).join('***');
}

function formatError(err) {
  if (!err) return 'Unknown error';
  const msg = err.message || String(err);
  const cause = err.cause;
  if (!cause) return sanitize(msg);
  const causeParts = [];
  if (cause.code) causeParts.push(`code=${cause.code}`);
  if (cause.message && cause.message !== msg) causeParts.push(cause.message);
  if (causeParts.length === 0) return sanitize(msg);
  return sanitize(`${msg} (cause: ${causeParts.join(', ')})`);
}

async function giteeRequest(pathname, options = {}) {
  const sep = pathname.includes('?') ? '&' : '?';
  const url = `${GITEE_API}${pathname}${sep}access_token=${encodeURIComponent(GITEE_TOKEN)}`;
  const method = (options.method || 'GET').toUpperCase();

  for (let attempt = 1; attempt <= MAX_API_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        headers: { Connection: 'close', ...(options.headers || {}) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_API_ATTEMPTS) {
        const delayMs = attempt * 2000;
        console.warn(
          `[sync-gitee-release] ${method} ${pathname} returned HTTP ${res.status} (attempt ${attempt}/${MAX_API_ATTEMPTS}), retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }
      return { ok: res.ok, status: res.status, data, text };
    } catch (err) {
      if (attempt < MAX_API_ATTEMPTS) {
        const delayMs = attempt * 2000;
        console.warn(
          `[sync-gitee-release] ${method} ${pathname} failed (attempt ${attempt}/${MAX_API_ATTEMPTS}): ${formatError(err)}; retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }
      throw new Error(`${method} ${pathname} failed after ${MAX_API_ATTEMPTS} attempts: ${formatError(err)}`);
    }
  }
}

async function resolveOwner() {
  const override = (process.env.GITEE_OWNER || '').trim();
  if (override) return override;

  const reposRes = await giteeRequest('/user/repos?type=personal&sort=updated&per_page=100');
  if (reposRes.ok && Array.isArray(reposRes.data)) {
    const targetLower = GITEE_REPO.toLowerCase();
    const matched =
      reposRes.data.find((r) => r && (r.path === GITEE_REPO || r.name === GITEE_REPO)) ||
      reposRes.data.find(
        (r) =>
          r &&
          ((r.path && String(r.path).toLowerCase() === targetLower) ||
            (r.name && String(r.name).toLowerCase() === targetLower))
      );
    const nsPath = matched && matched.namespace && matched.namespace.path;
    if (nsPath) {
      return String(nsPath).trim();
    }
  }

  const userRes = await giteeRequest('/user');
  if (userRes.ok && userRes.data && userRes.data.login) {
    return String(userRes.data.login).trim();
  }

  throw new Error(
    `Failed to resolve Gitee owner (/user/repos HTTP ${reposRes.status}, /user HTTP ${userRes.status}). ` +
      `Set vars.GITEE_OWNER or ensure GITEE_TOKEN has projects scope.`
  );
}

function collectAssets() {
  if (!fs.existsSync(OUT_DIR)) {
    throw new Error(`OUT_DIR not found: ${OUT_DIR}`);
  }
  const apks = fs
    .readdirSync(OUT_DIR)
    .filter((f) => f.endsWith('.apk'))
    .sort();
  if (apks.length === 0) {
    throw new Error(`No APK assets found in ${OUT_DIR}`);
  }
  return apks;
}

async function pushToGitee(owner) {
  const remoteUrl =
    `https://${encodeURIComponent(owner)}:${encodeURIComponent(GITEE_TOKEN)}` +
    `@gitee.com/${encodeURIComponent(owner)}/${encodeURIComponent(GITEE_REPO)}.git`;
  for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
    try {
      execFileSync(
        'git',
        ['push', '--force', remoteUrl, 'HEAD:refs/heads/main', `HEAD:refs/tags/${RELEASE_TAG}`],
        { stdio: 'pipe' }
      );
      return;
    } catch (err) {
      const stderr = sanitize(err.stderr ? err.stderr.toString('utf8') : err.message);
      if (attempt < MAX_PUSH_ATTEMPTS) {
        const delayMs = attempt * 3000;
        console.warn(
          `[sync-gitee-release] git push failed (attempt ${attempt}/${MAX_PUSH_ATTEMPTS}): ${stderr}; retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }
      throw new Error(`Failed to push main and tag ${RELEASE_TAG} to Gitee: ${stderr}`);
    }
  }
}

async function upsertRelease(owner, title, notes) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(GITEE_REPO)}`;
  const listRes = await giteeRequest(`${repoPath}/releases?per_page=100`);
  if (!listRes.ok) {
    throw new Error(`Failed to list Gitee releases (HTTP ${listRes.status}): ${sanitize(listRes.text)}`);
  }

  const existing = Array.isArray(listRes.data)
    ? listRes.data.find((r) => r && r.tag_name === RELEASE_TAG)
    : null;

  if (existing && existing.id) {
    const releaseId = existing.id;
    const updated = await giteeRequest(`${repoPath}/releases/${releaseId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: GITEE_TOKEN,
        tag_name: RELEASE_TAG,
        name: title,
        body: notes,
        prerelease: false,
      }),
    });
    if (!updated.ok) {
      throw new Error(`Failed to update Gitee release (HTTP ${updated.status}): ${sanitize(updated.text)}`);
    }
    return releaseId;
  }

  const created = await giteeRequest(`${repoPath}/releases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      access_token: GITEE_TOKEN,
      tag_name: RELEASE_TAG,
      name: title,
      body: notes,
      target_commitish: 'main',
      prerelease: false,
    }),
  });
  if (!created.ok || !created.data || !created.data.id) {
    const recheckRes = await giteeRequest(`${repoPath}/releases?per_page=100`);
    const matched = Array.isArray(recheckRes.data)
      ? recheckRes.data.find((r) => r && r.tag_name === RELEASE_TAG)
      : null;
    if (matched && matched.id) {
      return matched.id;
    }
    throw new Error(`Failed to create Gitee release (HTTP ${created.status}): ${sanitize(created.text)}`);
  }
  return created.data.id;
}

async function replaceAttachments(owner, releaseId, files) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(GITEE_REPO)}`;
  const listRes = await giteeRequest(`${repoPath}/releases/${releaseId}/attach_files`);
  if (!listRes.ok) {
    throw new Error(`Failed to list Gitee release assets (HTTP ${listRes.status}): ${sanitize(listRes.text)}`);
  }

  if (Array.isArray(listRes.data)) {
    for (const att of listRes.data) {
      if (!att || !att.id) continue;
      const delRes = await giteeRequest(`${repoPath}/releases/${releaseId}/attach_files/${att.id}`, {
        method: 'DELETE',
      });
      if (!delRes.ok && delRes.status !== 404) {
        throw new Error(
          `Failed to delete stale Gitee asset ${att.name || att.id} (HTTP ${delRes.status}): ${sanitize(delRes.text)}`
        );
      }
    }
  }

  for (const fileName of files) {
    const filePath = path.join(OUT_DIR, fileName);
    let raw;
    try {
      raw = execFileSync(
        'curl',
        [
          '--silent',
          '--show-error',
          '--connect-timeout',
          '25',
          '--max-time',
          '180',
          '--retry',
          '3',
          '--retry-delay',
          '3',
          '--retry-all-errors',
          '--write-out',
          '\n%{http_code}',
          '-X',
          'POST',
          `${GITEE_API}${repoPath}/releases/${releaseId}/attach_files`,
          '-F',
          `access_token=${GITEE_TOKEN}`,
          '-F',
          `file=@${filePath};filename=${fileName};type=application/vnd.android.package-archive`,
        ],
        { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
      );
    } catch (err) {
      const msg = sanitize(err.stderr ? err.stderr.toString('utf8') : err.message);
      throw new Error(`curl upload failed for Gitee asset ${fileName}: ${msg}`);
    }

    const lastNewline = raw.lastIndexOf('\n');
    const bodyText = lastNewline >= 0 ? raw.slice(0, lastNewline) : '';
    const statusCode = Number((lastNewline >= 0 ? raw.slice(lastNewline + 1) : raw).trim());

    if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
      throw new Error(
        `Failed to upload Gitee asset ${fileName} (HTTP ${statusCode}): ${sanitize(bodyText)}`
      );
    }

    try {
      const parsed = bodyText ? JSON.parse(bodyText) : null;
      console.log(
        `[sync-gitee-release] Uploaded ${fileName} -> id=${parsed?.id ?? 'unknown'}, name=${parsed?.name ?? fileName}`
      );
    } catch {
      console.log(`[sync-gitee-release] Uploaded ${fileName} (HTTP ${statusCode})`);
    }
  }

  const verifyRes = await giteeRequest(`${repoPath}/releases/${releaseId}/attach_files`);
  if (!verifyRes.ok || !Array.isArray(verifyRes.data)) {
    throw new Error(
      `Failed to verify Gitee release assets (HTTP ${verifyRes.status}): ${sanitize(verifyRes.text)}`
    );
  }
  const uploadedNames = new Set(verifyRes.data.map((a) => a && a.name).filter(Boolean));
  const missing = files.filter((f) => !uploadedNames.has(f));
  if (missing.length > 0) {
    throw new Error(
      `Gitee attachment upload did not persist (${missing.join(', ')} missing from attach_files: ${JSON.stringify([...uploadedNames])})`
    );
  }
}

async function main() {
  const owner = await resolveOwner();
  console.log(`[sync-gitee-release] Resolved repo: ${owner}/${GITEE_REPO}`);
  const title = fs.readFileSync(path.join(OUT_DIR, 'title.txt'), 'utf8').trim();
  const notes = fs.readFileSync(path.join(OUT_DIR, 'release-notes.md'), 'utf8');
  const files = collectAssets();

  console.log(`[sync-gitee-release] Pushing main & tag ${RELEASE_TAG} to Gitee...`);
  await pushToGitee(owner);
  console.log(`[sync-gitee-release] Upserting Gitee release ${RELEASE_TAG}...`);
  const releaseId = await upsertRelease(owner, title, notes);
  console.log(`[sync-gitee-release] Uploading ${files.length} asset(s) to release ${releaseId}...`);
  await replaceAttachments(owner, releaseId, files);

  console.log(`Synced Gitee release ${owner}/${GITEE_REPO}@${RELEASE_TAG} (${files.length} assets).`);
}

main().catch((err) => {
  console.error(`[sync-gitee-release] ERROR: ${formatError(err)}`);
  process.exit(1);
});
