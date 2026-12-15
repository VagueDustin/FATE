// scripts/store-submit.mjs against a fake Partner Center: the order of the API calls, what is PUT
// back, the cleanup of a half-made submission, and the guards that stop before anything is sent.
// Plus static checks on the `store` job in build-windows.yml, which holds the Partner Center secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StoreError, compareVersions, parseVersion, prepareSubmission, submit } from '../scripts/store-submit.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.test/v1.0/my';
const APP = '9N09HG8R34QD';
const UPLOAD_URL = 'https://blob.test/sub?sv=2019-02-02&sig=abc';

const ENV = {
  PARTNER_CENTER_TENANT_ID: '11111111-2222-3333-4444-555555555555',
  PARTNER_CENTER_CLIENT_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  PARTNER_CENTER_CLIENT_SECRET: 'not-a-real-secret',
  MSSTORE_APP_ID: APP,
  VERSION: '1.18.0',
  STORE_LOGIN_BASE: 'https://login.test',
  STORE_API_BASE: API,
};

function lastPublished() {
  return {
    id: '1152921504000000001',
    fileUploadUrl: UPLOAD_URL,
    applicationPackages: [
      { fileName: 'FATE 1.17.0.appx', fileStatus: 'Uploaded', id: '1', version: '1.17.0.0', architecture: 'x64' },
    ],
    targetPublishMode: 'Manual',
    listings: { 'en-us': { baseListing: { title: 'FATE' } } },
  };
}

/** A fake Partner Center. `overrides` replaces a route's response by "METHOD path" key. */
function fakeStore({ overrides = {}, statuses = ['CommitStarted', 'PreProcessing'], pending = null } = {}) {
  const calls = [];
  const statusQueue = [...statuses];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const u = String(url);
    const key = `${method} ${u.replace(API, '').replace('https://login.test', 'LOGIN').replace(/\?.*$/, '')}`;
    calls.push({ key, url: u, init });
    if (overrides[key]) {
      const o = overrides[key];
      return typeof o === 'function' ? o(calls) : o.clone();
    }
    switch (key) {
      case `POST LOGIN/${ENV.PARTNER_CENTER_TENANT_ID}/oauth2/token`:
        return json(200, { access_token: 'tok' });
      case `GET /applications/${APP}`:
        return json(200, { id: APP, pendingApplicationSubmission: pending });
      case `POST /applications/${APP}/submissions`:
        return json(201, lastPublished());
      case 'PUT https://blob.test/sub':
        return new Response(null, { status: 201 });
      case `GET /applications/${APP}/submissions/1152921504000000001`:
        return json(200, lastPublished());
      case `PUT /applications/${APP}/submissions/1152921504000000001`:
        return json(200, JSON.parse(init.body));
      case `POST /applications/${APP}/submissions/1152921504000000001/commit`:
        return json(202, { status: 'CommitStarted' });
      case `GET /applications/${APP}/submissions/1152921504000000001/status`:
        return json(200, { status: statusQueue.length > 1 ? statusQueue.shift() : statusQueue[0], statusDetails: {} });
      case `DELETE /applications/${APP}/submissions/1152921504000000001`:
        return new Response(null, { status: 204 });
      default:
        return json(404, { error: `no route ${key}` });
    }
  };
  return { calls, fetchImpl, keys: () => calls.map((c) => c.key) };
}

let dir;
function zipFile() {
  dir ??= mkdtempSync(join(tmpdir(), 'fate-store-'));
  const p = join(dir, 'store-upload.zip');
  writeFileSync(p, Buffer.from('PK fake zip'));
  return p;
}
test.after(() => dir && rmSync(dir, { recursive: true, force: true }));

const run = (store, env = ENV) =>
  submit({ env, zipPath: zipFile(), packageName: 'FATE 1.18.0.appx', fetchImpl: store.fetchImpl, sleep: async () => {}, pollIntervalMs: 0 });

test('a release is uploaded, replaces the old package, publishes immediately and is committed', async () => {
  const store = fakeStore();
  const result = await run(store);
  assert.deepEqual(result, { submissionId: '1152921504000000001', status: 'PreProcessing' });
  assert.deepEqual(store.keys(), [
    `POST LOGIN/${ENV.PARTNER_CENTER_TENANT_ID}/oauth2/token`,
    `GET /applications/${APP}`,
    `POST /applications/${APP}/submissions`,
    'PUT https://blob.test/sub',
    `PUT /applications/${APP}/submissions/1152921504000000001`,
    `POST /applications/${APP}/submissions/1152921504000000001/commit`,
    `GET /applications/${APP}/submissions/1152921504000000001/status`,
    `GET /applications/${APP}/submissions/1152921504000000001/status`,
  ]);

  const token = store.calls[0];
  const form = new URLSearchParams(String(token.init.body));
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('resource'), 'https://manage.devcenter.microsoft.com');
  assert.equal(form.get('client_secret'), ENV.PARTNER_CENTER_CLIENT_SECRET);

  for (const c of store.calls.slice(1)) {
    if (new URL(c.url).host === 'blob.test') {
      // The SAS URL carries its own authorization; the bearer token never goes to blob storage.
      assert.equal(c.url, UPLOAD_URL);
      assert.equal(c.init.headers['x-ms-blob-type'], 'BlockBlob');
      assert.equal(c.init.headers['x-ms-version'], '2020-04-08');
      assert.equal(c.init.headers.Authorization, undefined);
    } else {
      assert.equal(c.init.headers.Authorization, 'Bearer tok');
    }
  }

  const put = JSON.parse(store.calls[4].init.body);
  assert.equal(put.targetPublishMode, 'Immediate');
  assert.deepEqual(
    put.applicationPackages.map((p) => [p.fileName, p.fileStatus]),
    [['FATE 1.17.0.appx', 'PendingDelete'], ['FATE 1.18.0.appx', 'PendingUpload']],
  );
  assert.deepEqual(put.listings, lastPublished().listings, 'the listing is carried over untouched');
});

test('a submission already in progress stops the run before anything is created', async () => {
  const store = fakeStore({ pending: { id: '999', resourceLocation: 'x' } });
  await assert.rejects(run(store), (err) => err instanceof StoreError && /already has a submission in progress in Partner Center \(999\)/.test(err.message));
  assert.ok(!store.keys().some((k) => k.startsWith('POST /') || k.startsWith('DELETE')));
});

test('a failed upload deletes the half-made submission', async () => {
  const store = fakeStore({ overrides: { 'PUT https://blob.test/sub': new Response('denied', { status: 403 }) } });
  await assert.rejects(run(store), /Uploading the package failed: HTTP 403/);
  assert.equal(store.keys().at(-1), `DELETE /applications/${APP}/submissions/1152921504000000001`);
  assert.ok(!store.keys().some((k) => k.endsWith('/commit')));
});

test('a version that is not higher than the Store\'s is refused, and the submission deleted', async () => {
  const store = fakeStore();
  await assert.rejects(run(store, { ...ENV, VERSION: '1.17.0' }), /must be higher/);
  assert.equal(store.keys().at(-1), `DELETE /applications/${APP}/submissions/1152921504000000001`);
});

test('a commit Partner Center rejects is reported with its errors and left in place', async () => {
  const store = fakeStore({
    overrides: {
      [`GET /applications/${APP}/submissions/1152921504000000001/status`]: new Response(
        JSON.stringify({ status: 'CommitFailed', statusDetails: { errors: [{ code: 'InvalidParameterValue', details: 'bad package' }] } }),
        { status: 200 },
      ),
    },
  });
  await assert.rejects(run(store), /InvalidParameterValue: bad package/);
  assert.ok(!store.keys().some((k) => k.startsWith('DELETE')));
});

test('throttling and server errors are retried', async () => {
  let n = 0;
  const store = fakeStore({
    overrides: {
      [`POST LOGIN/${ENV.PARTNER_CENTER_TENANT_ID}/oauth2/token`]: () =>
        ++n < 3 ? new Response('busy', { status: n === 1 ? 429 : 503 }) : new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }),
    },
  });
  await run(store);
  assert.equal(n, 3);
});

test('a create whose answer is lost carries on with the submission Partner Center made, not a second POST', async () => {
  let created = false;
  const store = fakeStore({
    overrides: {
      [`POST /applications/${APP}/submissions`]: () => {
        created = true;
        return new Response('gateway timeout', { status: 504 });
      },
      [`GET /applications/${APP}`]: () =>
        new Response(JSON.stringify({ id: APP, pendingApplicationSubmission: created ? { id: '1152921504000000001' } : null }), { status: 200 }),
    },
  });
  const result = await run(store);
  assert.equal(result.submissionId, '1152921504000000001');
  assert.equal(store.keys().filter((k) => k === `POST /applications/${APP}/submissions`).length, 1);
  assert.deepEqual(store.keys().slice(2, 6), [
    `POST /applications/${APP}/submissions`,
    `GET /applications/${APP}`,
    `GET /applications/${APP}/submissions/1152921504000000001`,
    'PUT https://blob.test/sub',
  ]);
});

test('a create that failed without making anything is retried', async () => {
  let n = 0;
  const store = fakeStore({
    overrides: {
      [`POST /applications/${APP}/submissions`]: () =>
        ++n < 2 ? new Response('busy', { status: 503 }) : new Response(JSON.stringify(lastPublished()), { status: 201 }),
    },
  });
  await run(store);
  assert.equal(n, 2);
});

test('a create refused with 409 and nothing pending stops without retrying', async () => {
  const store = fakeStore({ overrides: { [`POST /applications/${APP}/submissions`]: new Response('conflict', { status: 409 }) } });
  await assert.rejects(run(store), /Creating the submission failed: HTTP 409/);
  assert.equal(store.keys().filter((k) => k === `POST /applications/${APP}/submissions`).length, 1);
  assert.ok(!store.keys().some((k) => k.startsWith('DELETE')));
});

test('a bad sign-in is a clear error', async () => {
  const store = fakeStore({
    overrides: { [`POST LOGIN/${ENV.PARTNER_CENTER_TENANT_ID}/oauth2/token`]: new Response('{"error":"invalid_client"}', { status: 401 }) },
  });
  await assert.rejects(run(store), /Sign-in to Microsoft Entra ID .* HTTP 401/);
  assert.equal(store.calls.length, 1);
});

test('missing or malformed settings stop before any request', async () => {
  const store = fakeStore();
  await assert.rejects(run(store, { ...ENV, PARTNER_CENTER_CLIENT_SECRET: '' }), /Missing PARTNER_CENTER_CLIENT_SECRET/);
  await assert.rejects(run(store, { ...ENV, MSSTORE_APP_ID: 'FATE' }), /not a Store ID/);
  assert.equal(store.calls.length, 0);
});

test('versions compare numerically, with the fourth part defaulting to 0', () => {
  assert.deepEqual(parseVersion('1.17.0'), [1, 17, 0, 0]);
  assert.deepEqual(parseVersion('1.17.0.0'), [1, 17, 0, 0]);
  assert.equal(parseVersion('1.17.0-beta.1'), null);
  assert.equal(compareVersions(parseVersion('1.10.0'), parseVersion('1.9.9')), 1);
  assert.throws(() => prepareSubmission(lastPublished(), { packageName: 'x.appx', version: '1.16.9' }), StoreError);
});

test('the store job: release tags only, no prereleases, no npm, secrets only there', () => {
  // A Windows checkout has CRLF line endings.
  const wf = readFileSync(join(root, '.github', 'workflows', 'build-windows.yml'), 'utf8').replace(/\r\n/g, '\n');
  const start = wf.indexOf('\n  store:\n');
  assert.ok(start > 0, 'build-windows.yml has a store job');
  const job = wf.slice(start);
  assert.match(job, /if: needs\.build\.outputs\.release_tag != '' && !contains\(needs\.build\.outputs\.release_tag, '-'\)/);
  assert.doesNotMatch(job, /\bnpm\b|\bnpx\b|setup-node/, 'nothing from the registry runs beside the secret');
  for (const line of job.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l))) {
    assert.match(line, /uses: actions\/(checkout|download-artifact)@[0-9a-f]{40} # v/, `pinned first-party action: ${line.trim()}`);
  }
  // Nowhere else in the file may name the Partner Center secrets.
  assert.doesNotMatch(wf.slice(0, start), /PARTNER_CENTER_|MSSTORE_APP_ID/);
});
