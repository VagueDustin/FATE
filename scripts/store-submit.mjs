// Submits a new .appx to the Microsoft Store through the Partner Center submission API.
// Run by the `store` job in .github/workflows/build-windows.yml on every release tag; plain Node,
// no packages, so nothing but this file runs in the job that holds the Partner Center secret.
//
//   node scripts/store-submit.mjs <upload.zip> <package file name inside the zip>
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
//   3. create a submission (a copy of the last published one: listings, pricing, ages unchanged)
//   4. upload the zip to the submission's blob URL
//   5. mark the old packages PendingDelete, add the new one, publish as soon as certified
//   6. commit, then wait until Partner Center has accepted it (CommitStarted -> PreProcessing ...)
// If anything fails between 3 and 6, the half-made submission is deleted again, so the next run
// (a re-run, or the next release) is not blocked by it.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const RESOURCE = 'https://manage.devcenter.microsoft.com';

export class StoreError extends Error {}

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
 */
export function prepareSubmission(submission, { packageName, version, friendlyName }) {
  const next = structuredClone(submission);
  const wanted = parseVersion(version);
  if (!wanted) throw new StoreError(`VERSION "${version}" is not X.Y.Z.`);
  const packages = Array.isArray(next.applicationPackages) ? next.applicationPackages : [];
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
  next.applicationPackages = packages;
  next.targetPublishMode = 'Immediate';
  if (friendlyName) next.friendlyName = friendlyName;
  return next;
}

export async function submit({
  env = process.env,
  zipPath,
  packageName,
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
    // 4. Upload. x-ms-version 2020-04-08 lets one Put Blob take up to 5000 MiB; older versions,
    // which the SAS URL alone may imply, stop at 64 or 256 MiB, and the .appx is near 100 MB.
    const zip = await readFile(zipPath);
    log(`Uploading ${basename(zipPath)} (${(zip.length / 1048576).toFixed(1)} MB).`);
    await expectOk(
      await request(created.fileUploadUrl, {
        method: 'PUT',
        headers: { 'x-ms-blob-type': 'BlockBlob', 'x-ms-version': '2020-04-08' },
        body: zip,
      }, 'Uploading the package'),
      'Uploading the package',
    );

    // 5. Packages and publish mode.
    const body = prepareSubmission(created, {
      packageName,
      version: env.VERSION,
      friendlyName: `v${env.VERSION} (GitHub Actions${env.GITHUB_RUN_ID ? ` run ${env.GITHUB_RUN_ID}` : ''})`,
    });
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
  const [zipPath, packageName] = process.argv.slice(2);
  if (!zipPath || !packageName) {
    process.stderr.write('usage: node scripts/store-submit.mjs <upload.zip> <package file name inside the zip>\n');
    process.exit(2);
  }
  submit({ zipPath, packageName }).catch((err) => {
    process.stdout.write(`::error::${String(err.message).replace(/\n/g, '%0A')}\n`);
    if (!(err instanceof StoreError)) process.stderr.write(`${err.stack}\n`);
    process.exit(1);
  });
}
