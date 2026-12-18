#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RELEASE_TAG = (process.env.RELEASE_TAG || '').trim();
if (!RELEASE_TAG) {
  throw new Error('RELEASE_TAG environment variable is required.');
}

const ROOT_DIR = process.cwd();
const OUT_DIR = path.resolve(ROOT_DIR, process.env.OUT_DIR || 'release-assets');

const PRODUCTS = [
  {
    key: 'saylex',
    name: 'Saylex',
    manifestRelPath: 'global/saylex/android/latest.json',
    apkRelPath: 'global/saylex/android/saylex-latest.apk',
    assetPrefix: 'Saylex',
  },
  {
    key: 'translate',
    name: 'Saylex Translate',
    manifestRelPath: 'global/translate/android/latest.json',
    apkRelPath: 'global/translate/android/saylex-translate-latest.apk',
    assetPrefix: 'Saylex-Translate',
  },
  {
    key: 'suiyu',
    name: 'Suiyu Translate (随语翻译)',
    manifestRelPath: 'cn/translate/android/latest.json',
    apkRelPath: 'cn/translate/android/suiyu-latest.apk',
    assetPrefix: 'Suiyu-Translate',
  },
];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const entries = [];

for (const product of PRODUCTS) {
  const manifestPath = path.join(ROOT_DIR, product.manifestRelPath);
  const apkPath = path.join(ROOT_DIR, product.apkRelPath);

  if (!fs.existsSync(manifestPath) || !fs.existsSync(apkPath)) {
    continue;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const versionName = String(manifest.versionName || '').trim();
  const versionCode = Number(manifest.versionCode || 0);
  const packageId = String(manifest.packageId || '').trim();
  const expectedSha = String(manifest.sha256 || '').trim().toLowerCase();
  const changelog = String(manifest.changelog || '').trim();

  if (!versionName) {
    throw new Error(`Missing versionName in ${product.manifestRelPath}`);
  }

  const actualSha = sha256File(apkPath);
  if (expectedSha && actualSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for ${product.apkRelPath}: manifest=${expectedSha}, actual=${actualSha}`
    );
  }

  const stat = fs.statSync(apkPath);
  const assetName = `${product.assetPrefix}-v${versionName}.apk`;
  fs.copyFileSync(apkPath, path.join(OUT_DIR, assetName));

  entries.push({
    ...product,
    versionName,
    versionCode,
    packageId,
    sizeBytes: stat.size,
    sha256: actualSha,
    changelog,
    assetName,
  });
}

if (entries.length === 0) {
  throw new Error('No release APK manifests found in saylex-downloads.');
}

const shaSumsText = entries.map((e) => `${e.sha256}  ${e.assetName}`).join('\n') + '\n';
const shasumCmd = `shasum -a 256 ${entries.map((e) => e.assetName).join(' ')}`;

let title;
if (entries.length === 1) {
  const only = entries[0];
  title =
    RELEASE_TAG === `v${only.versionName}`
      ? `${only.name} ${RELEASE_TAG}`
      : `${only.name} ${RELEASE_TAG} (v${only.versionName})`;
} else {
  const uniqueVersions = [...new Set(entries.map((e) => e.versionName))];
  title = `Saylex Android Release ${RELEASE_TAG}`;
  if (!(uniqueVersions.length === 1 && RELEASE_TAG === `v${uniqueVersions[0]}`)) {
    const versionSummary = entries.map((e) => `${e.assetPrefix} v${e.versionName}`).join(' · ');
    title = `Saylex Android Release ${RELEASE_TAG} (${versionSummary})`;
  }
}
fs.writeFileSync(path.join(OUT_DIR, 'title.txt'), `${title}\n`, 'utf8');

const tableRows = entries
  .map((e) => {
    return `| **${e.name}** | \`v${e.versionName}\` (${e.versionCode}) | ${formatMiB(e.sizeBytes)} | \`${e.packageId}\` | \`${e.assetName}\` |`;
  })
  .join('\n');

const changelogItems = entries.filter((e) => e.changelog);
const changelogSection =
  changelogItems.length > 0
    ? [
        '',
        "## What's New / 更新说明",
        '',
        ...changelogItems.map((e) => `- **${e.name} (v${e.versionName})**: ${e.changelog}`),
      ].join('\n')
    : '';

const zhProductList = entries.map((e) => `**${e.name}**`).join('、');

const releaseNotes = [
  `官方正式签名的 Android 安装包，包含 ${zhProductList}。`,
  '',
  '| Product / 产品 | Version / 版本 | Size / 大小 | Package ID / 包名 | Asset / 附件名 |',
  '| :--- | :--- | :--- | :--- | :--- |',
  tableRows,
  changelogSection,
  '',
  '## Verify Integrity / 校验安装包完整性',
  '',
  '```bash',
  shasumCmd,
  '```',
  '',
  '```text',
  shaSumsText.trimEnd(),
  '```',
  '',
].join('\n');

fs.writeFileSync(path.join(OUT_DIR, 'release-notes.md'), releaseNotes, 'utf8');

console.log(`Prepared ${entries.length} release assets for ${RELEASE_TAG} in ${OUT_DIR}`);
