// Submits FATE to the Microsoft Store through the Partner Center submission API: the release's
// .appx, and the listing's name, What's new and logo. Run by the `store` job in
// .github/workflows/build-windows.yml; plain Node, no packages, so nothing but this file runs in
// the job that holds the Partner Center secret.
//
//   node scripts/store-submit.mjs --appx <FATE-Setup-X.Y.Z.appx> --images <dir> --changelog <CHANGELOG.md>
//   node scripts/store-submit.mjs --listing-only --images <dir> --changelog <CHANGELOG.md>
//
// --images is build/store-art from scripts/generate-store-art.mjs. --listing-only updates only the
// listing, for the version the Store already has (Run workflow with `store_listing`); it never
// sends a package.
//
// Environment:
//   PARTNER_CENTER_TENANT_ID, PARTNER_CENTER_CLIENT_ID, PARTNER_CENTER_CLIENT_SECRET
//       the Microsoft Entra application added to Partner Center with the Manager role
//       (scripts/setup-msstore-credentials.ps1 stores them as secrets)
//   MSSTORE_APP_ID   FATE's Store ID (9N...)
//   VERSION          the release's version, X.Y.Z; the .appx is X.Y.Z.0
//   STORE_LOGIN_BASE, STORE_API_BASE   test overrides of the two endpoints
//
// The steps (https://learn.microsoft.com/windows/uwp/monetize/manage-app-submissions):
//   1. a token for https://manage.devcenter.microsoft.com (client credentials)
//   2. stop if the app already has a pending submission: a release still in certification, or a
//      draft someone started in Partner Center. Deleting it here could throw away their work.
//   3. create a submission. Partner Center copies the last published one, listing included, so
//      everything this script does not set (description, screenshots, pricing, ages) carries over.
//   4. mark the old packages PendingDelete and add the new one (not with --listing-only); set the
//      listing's title, its What's new from CHANGELOG.md, and its logo; publish once certified
//   5. upload a zip of the new package and images to the submission's blob URL
//   6. commit, then wait until Partner Center has accepted it (CommitStarted -> PreProcessing ...)
// If anything fails between 3 and 6, the half-made submission is deleted again, so the next run
// (a re-run, or the next release) is not blocked by it.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const RESOURCE = 'https://manage.devcenter.microsoft.com';

export class StoreError extends Error {}

/**
 * The listing's title. A Store listing may only show a name reserved for the app in Partner Center
 * (Manage app names); "FATE Text Editor" is, beside the older full names. Matches the Start-menu
 * name (build.nsis.shortcutName, scripts/appx-manifest.cjs START_NAME).
 */
export const STORE_TITLE = 'FATE Text Editor';

/**
 * Listing images, from scripts/generate-store-art.mjs. For an app (not a game) the Store's logo is
 * the 1:1 300x300 "Icon"; it is always set, since a hand-uploaded one otherwise outlives every
 * package (the pre-1.17 badge did). The poster and box art are game logos, so they are replaced
 * only where the listing already has one, never added.
 */
export const STORE_IMAGES = [
  { fileName: 'tile-300.png', imageType: 'Icon', always: true },
  { fileName: 'box-2160x2160.png', imageType: 'StoreLogoSquare' },
  { fileName: 'poster-1440x2160.png', imageType: 'StoreLogo9x16' },
];

/** Partner Center's limit for "What's new in this version". */
export const RELEASE_NOTES_MAX = 1500;

/** Markdown inline marks to plain text: the Store shows What's new as it is. */
function plainText(markdown) {
  return markdown
    .replace(/\*\*\[[^\]]+\]\*\*\s*/g, '') // the CHANGELOG's **[Bugfix]** tags
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // [text](url)
    .replace(/\*\*|`/g, '')
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s.,;:)!?]|$)/g, '$1$2') // *emphasis*
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * What's new for VERSION: its CHANGELOG.md section as plain-text bullets. Over the Store's limit,
 * only each entry's bold headline is kept.
 */
export function releaseNotesFor(changelog, version) {
  const lines = String(changelog).replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.trim() === `## v${version}`);
  if (start < 0) throw new StoreError(`CHANGELOG.md has no "## v${version}" section for What's new.`);
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^## /.test(line)) break;
    const m = /^\s*- (.+)$/.exec(line);
    if (m) items.push(m[1]);
  }
  if (!items.length) throw new StoreError(`CHANGELOG.md's v${version} section has no entries.`);
  const full = items.map((i) => `• ${plainText(i)}`).join('\n');
  if (full.length <= RELEASE_NOTES_MAX) return full;
  const headlines = items
    .map((i) => {
      const m = /^(?:\*\*\[[^\]]+\]\*\*\s*)?\*\*(.+?)\*\*/.exec(i);
      return `• ${plainText(m ? m[1] : i)}`;
    })
    .join('\n');
  return headlines.length <= RELEASE_NOTES_MAX ? headlines : `${headlines.slice(0, RELEASE_NOTES_MAX - 1).replace(/\s+\S*$/, '')}…`;
}

/**
 * The listings to PUT back: every language gets the title and What's new, and the images in
 * `images` (those present on disk) replace the listing's current ones of the same type. Returns
 * the listings and the image files the zip must carry.
 */
export function prepareListings(listings, { title, releaseNotes, images }) {
  const next = structuredClone(listings ?? {});
  const locales = Object.keys(next);
  if (!locales.length) throw new StoreError('The submission has no Store listing to update.');
  const files = new Set();
  for (const locale of locales) {
    next[locale] ??= {};
    const base = (next[locale].baseListing ??= {});
    if (title) base.title = title;
    if (releaseNotes) base.releaseNotes = releaseNotes;
    const current = Array.isArray(base.images) ? base.images : [];
    for (const img of images) {
      const old = current.filter((i) => i.imageType === img.imageType && i.fileStatus !== 'PendingDelete');
      if (!img.always && old.length === 0) continue;
      for (const o of old) o.fileStatus = 'PendingDelete';
      current.push({ fileName: img.fileName, fileStatus: 'PendingUpload', imageType: img.imageType });
      files.add(img.fileName);
    }
    base.images = current;
  }
  return { listings: next, files: [...files] };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A zip of `entries` ({ name, data }), stored rather than deflated: the .appx and the PNGs are
 * compressed already. Written here so the secret-holding job needs no zip tool, and so the zip
 * holds exactly what the submission names.
 */
export function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  if (offset + cd.length > 0xffffffff) throw new StoreError('The upload is over 4 GB, too big for a plain zip.');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

/** Hide a value in GitHub Actions logs from here on. */
function mask(value) {
  if (process.env.GITHUB_ACTIONS === 'true' && value) process.stdout.write(`::add-mask::${value}\n`);
}

/** "1.17.0" or "1.17.0.0" -> [1, 17, 0, 0]; anything else -> null. */
export function parseVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(text ?? '').trim());
  return m ? [m[1], m[2], m[3], m[4] ?? '0'].map(Number) : null;
}

export function compareVersions(a, b) {
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/**
 * The submission body to PUT back: every package already on the Store is replaced by the new one,
 * and the submission goes live as soon as it passes certification. Refuses a version that is not
 * higher than one already on the Store, which Partner Center would only reject later.
 *
 * listingOnly leaves the packages alone, and requires the Store's newest package to be VERSION
 * itself: a listing update is for the release the Store already has.
 */
export function prepareSubmission(submission, { packageName, version, friendlyName, listingOnly = false }) {
  const next = structuredClone(submission);
  const wanted = parseVersion(version);
  if (!wanted) throw new StoreError(`VERSION "${version}" is not X.Y.Z.`);
  const packages = Array.isArray(next.applicationPackages) ? next.applicationPackages : [];
  if (listingOnly) {
    const versions = packages.map((p) => parseVersion(p.version)).filter(Boolean).sort(compareVersions);
    const newest = versions.at(-1);
    if (!newest || compareVersions(newest, wanted) !== 0) {
      throw new StoreError(
        `The Store's package is ${newest ? newest.join('.') : 'missing'}, not ${wanted.join('.')}. A listing-only ` +
          'update is for the version the Store already has: run it from a checkout at that version.',
      );
    }
  } else {
    for (const pkg of packages) {
      const have = parseVersion(pkg.version);
      if (have && compareVersions(have, wanted) >= 0) {
        throw new StoreError(
          `The Store already has ${pkg.fileName ?? 'a package'} at version ${pkg.version}; ` +
            `${packageName} (${wanted.join('.')}) must be higher.`,
        );
      }
      pkg.fileStatus = 'PendingDelete';
    }
    packages.push({
      fileName: packageName,
      fileStatus: 'PendingUpload',
      minimumDirectXVersion: 'None',
      minimumSystemRam: 'None',
    });
  }
  next.applicationPackages = packages;
  next.targetPublishMode = 'Immediate';
  if (friendlyName) next.friendlyName = friendlyName;
  return next;
}

export async function submit({
  env = process.env,
  appxPath,
  imageDir,
  changelog,
  listingOnly = false,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollIntervalMs = 30_000,
  pollTimeoutMs = 20 * 60_000,
}) {
  const required = ['PARTNER_CENTER_TENANT_ID', 'PARTNER_CENTER_CLIENT_ID', 'PARTNER_CENTER_CLIENT_SECRET', 'MSSTORE_APP_ID', 'VERSION'];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new StoreError(`Missing ${missing.join(', ')}.`);
  const appId = env.MSSTORE_APP_ID.trim();
  if (!/^9[A-Z0-9]{11}$/.test(appId)) throw new StoreError('MSSTORE_APP_ID is not a Store ID (9 and 11 more letters or digits).');
  if (!listingOnly && !appxPath) throw new StoreError('No .appx given (--appx).');
  // Everything read from disk is checked before the first request.
  const releaseNotes = releaseNotesFor(changelog ?? '', env.VERSION);
  const images = STORE_IMAGES.filter((img) => imageDir && existsSync(join(imageDir, img.fileName)));
  const absent = STORE_IMAGES.filter((img) => img.always && !images.includes(img)).map((img) => img.fileName);
  if (absent.length) throw new StoreError(`Missing listing image ${absent.join(', ')} in ${imageDir ?? '(no --images)'}.`);
  const packageName = listingOnly ? null : basename(appxPath);
  const loginBase = (env.STORE_LOGIN_BASE || 'https://login.microsoftonline.com').replace(/\/$/, '');
  const apiBase = (env.STORE_API_BASE || `${RESOURCE}/v1.0/my`).replace(/\/$/, '');

  // Transient failures (throttling, 5xx, a dropped connection) are retried; anything else is final.
  async function request(url, init = {}, what = url) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, init);
      } catch (err) {
        if (attempt >= 4) throw new StoreError(`${what}: ${err.message}`);
        await sleep(5_000 * attempt);
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        await sleep(5_000 * attempt);
        continue;
      }
      return res;
    }
  }

  async function expectOk(res, what) {
    if (res.ok) return res;
    const body = await res.text().catch(() => '');
    throw new StoreError(`${what} failed: HTTP ${res.status} ${body.slice(0, 2000)}`);
  }

  // 1. Token.
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.PARTNER_CENTER_CLIENT_ID.trim(),
    client_secret: env.PARTNER_CENTER_CLIENT_SECRET,
    resource: RESOURCE,
  });
  const tokenRes = await expectOk(
    await request(`${loginBase}/${encodeURIComponent(env.PARTNER_CENTER_TENANT_ID.trim())}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    }, 'Sign-in'),
    'Sign-in to Microsoft Entra ID (check the tenant ID, client ID and client secret)',
  );
  const token = (await tokenRes.json()).access_token;
  if (!token) throw new StoreError('Sign-in returned no access token.');
  mask(token);
  const auth = { Authorization: `Bearer ${token}` };
  const api = (path) => `${apiBase}/applications/${appId}${path}`;
  const getJson = async (path, what) => (await expectOk(await request(api(path), { headers: auth }, what), what)).json();

  // 2. Pending submission?
  const app = await getJson('', 'Reading the app (is the Entra application a Manager in Partner Center?)');
  const pending = app.pendingApplicationSubmission;
  if (pending?.id) {
    throw new StoreError(
      `FATE already has a submission in progress in Partner Center (${pending.id}). A release still in ` +
        'certification, or a draft, has to finish or be deleted (Partner Center -> Apps and games -> FATE) ' +
        'before the next one can be sent. Then re-run this job.',
    );
  }

  // 3. New submission. Not retried blindly like the other calls: Partner Center may have created it
  // even though the answer was lost (a dropped connection, a 5xx, a 409 on the replay), and a
  // second POST would then fail and leave that draft behind with no id to delete it by. So after
  // any such failure, re-read the app: a pending submission there now, when step 2 found none, is
  // the one this POST made, and the run carries on with it (and deletes it if a later step fails).
  async function createSubmission() {
    for (let attempt = 1; ; attempt++) {
      let res = null;
      let failure;
      try {
        res = await fetchImpl(api('/submissions'), { method: 'POST', headers: auth });
      } catch (err) {
        failure = err.message;
      }
      if (res?.ok) return res.json();
      if (res && res.status !== 409 && res.status !== 429 && res.status < 500) await expectOk(res, 'Creating the submission');
      failure ??= `HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 2000)}`;
      const made = (await getJson('', 'Reading the app')).pendingApplicationSubmission?.id;
      if (made) {
        log(`Creating the submission returned ${failure.split('\n')[0]}, but Partner Center has one now (${made}); carrying on with it.`);
        return getJson(`/submissions/${made}`, 'Reading the new submission');
      }
      if (res?.status === 409 || attempt >= 4) throw new StoreError(`Creating the submission failed: ${failure}`);
      await sleep(5_000 * attempt);
    }
  }
  const created = await createSubmission();
  const subId = created.id;
  if (!subId || !created.fileUploadUrl) throw new StoreError('Partner Center returned a submission without an id or upload URL.');
  mask(created.fileUploadUrl);
  log(`Created submission ${subId}.`);

  try {
    // 4. Packages, listing and publish mode.
    const body = prepareSubmission(created, {
      packageName,
      version: env.VERSION,
      listingOnly,
      friendlyName: `v${env.VERSION}${listingOnly ? ' listing' : ''} (GitHub Actions${env.GITHUB_RUN_ID ? ` run ${env.GITHUB_RUN_ID}` : ''})`,
    });
    const { listings, files } = prepareListings(body.listings, { title: STORE_TITLE, releaseNotes, images });
    body.listings = listings;

    // 5. Upload. x-ms-version 2020-04-08 lets one Put Blob take up to 5000 MiB; older versions,
    // which the SAS URL alone may imply, stop at 64 or 256 MiB, and the .appx is near 170 MB.
    const entries = [];
    if (!listingOnly) entries.push({ name: packageName, data: await readFile(appxPath) });
    for (const name of files) entries.push({ name, data: await readFile(join(imageDir, name)) });
    const zip = storedZip(entries);
    log(`Uploading ${entries.map((e) => e.name).join(', ')} (${(zip.length / 1048576).toFixed(1)} MB).`);
    await expectOk(
      await request(created.fileUploadUrl, {
        method: 'PUT',
        headers: { 'x-ms-blob-type': 'BlockBlob', 'x-ms-version': '2020-04-08' },
        body: zip,
      }, 'Uploading the package'),
      'Uploading the package',
    );

    await expectOk(
      await request(api(`/submissions/${subId}`), {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, 'Updating the submission'),
      'Updating the submission',
    );

    // 6. Commit.
    await expectOk(
      await request(api(`/submissions/${subId}/commit`), { method: 'POST', headers: auth }, 'Committing the submission'),
      'Committing the submission',
    );
    log('Committed; waiting for Partner Center to accept it.');
  } catch (err) {
    log(`Deleting the unfinished submission ${subId}.`);
    const res = await request(api(`/submissions/${subId}`), { method: 'DELETE', headers: auth }, 'Deleting the submission').catch(() => null);
    if (!res?.ok) log(`Could not delete it (HTTP ${res?.status ?? 'error'}); delete it in Partner Center before the next release.`);
    throw err;
  }

  const deadline = Date.now() + pollTimeoutMs;
  for (;;) {
    const status = await getJson(`/submissions/${subId}/status`, 'Reading the submission status');
    if (status.status === 'CommitFailed') {
      const errors = (status.statusDetails?.errors ?? []).map((e) => `${e.code}: ${e.details}`).join('\n  ');
      throw new StoreError(`Partner Center rejected the submission ${subId}:\n  ${errors || 'no details given'}\nFix it in Partner Center (the submission stays there as a draft).`);
    }
    if (status.status !== 'CommitStarted') {
      log(`Submission ${subId} is ${status.status}. It goes live once Microsoft certifies it (usually within three days).`);
      return { submissionId: subId, status: status.status };
    }
    if (Date.now() > deadline) {
      log(`Submission ${subId} is still being processed; follow it in Partner Center.`);
      return { submissionId: subId, status: status.status };
    }
    await sleep(pollIntervalMs);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const usage = 'usage: node scripts/store-submit.mjs (--appx <file.appx> | --listing-only) --images <dir> --changelog <CHANGELOG.md>\n';
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        appx: { type: 'string' },
        images: { type: 'string' },
        changelog: { type: 'string' },
        'listing-only': { type: 'boolean', default: false },
      },
    }));
  } catch (err) {
    process.stderr.write(`${err.message}\n${usage}`);
    process.exit(2);
  }
  const listingOnly = values['listing-only'];
  if (!values.images || !values.changelog || listingOnly === Boolean(values.appx)) {
    process.stderr.write(usage);
    process.exit(2);
  }
  readFile(values.changelog, 'utf8')
    .then((changelog) => submit({ appxPath: values.appx, imageDir: values.images, changelog, listingOnly }))
    .catch((err) => {
      process.stdout.write(`::error::${String(err.message).replace(/\n/g, '%0A')}\n`);
      if (!(err instanceof StoreError)) process.stderr.write(`${err.stack}\n`);
      process.exit(1);
    });
}
