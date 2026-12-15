// scripts/store-submit.mjs against a fake Partner Center: the order of the API calls, what is PUT
// back (packages and listing), the zip that is uploaded, the cleanup of a half-made submission,
// and the guards that stop before anything is sent.
// Plus static checks on the `store` job in build-windows.yml, which holds the Partner Center secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RELEASE_NOTES_MAX,
  STORE_TITLE,
  StoreError,
  compareVersions,
  crc32,
  parseVersion,
  prepareListings,
  prepareSubmission,
  releaseNotesFor,
  storedZip,
  submit,
} from '../scripts/store-submit.mjs';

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
    listings: {
      'en-us': {
        baseListing: {
          title: 'FATE - Formatted Article and Text Editor',
          releaseNotes: 'FATE is now a full editor.',
          description: 'Kept as it is.',
          images: [
            { id: '7', fileName: 'old-badge.png', fileStatus: 'Uploaded', imageType: 'Icon' },
            { id: '8', fileName: 'shot.png', fileStatus: 'Uploaded', imageType: 'Screenshot' },
          ],
        },
      },
    },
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

const CHANGELOG = `# Changelog

## v1.18.0
- **[Bugfix]** **One FATE in Start.** Windows had added a *second* shortcut; see [the notes](https://example.test).
- **[Enhancement]** **Sharper icons.** The \`toolbar\` is crisper.

## v1.17.0
- **[New]** **A new app icon.** Older.
`;

let dir;
function fixtures() {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'fate-store-'));
    writeFileSync(join(dir, 'FATE 1.18.0.appx'), Buffer.from('fake appx'));
    mkdirSync(join(dir, 'art'));
    for (const f of ['tile-300.png', 'box-2160x2160.png', 'poster-1440x2160.png']) writeFileSync(join(dir, 'art', f), Buffer.from(`png ${f}`));
  }
  return { appxPath: join(dir, 'FATE 1.18.0.appx'), imageDir: join(dir, 'art') };
}
test.after(() => dir && rmSync(dir, { recursive: true, force: true }));

const run = (store, env = ENV, extra = {}) =>
  submit({ env, ...fixtures(), changelog: CHANGELOG, fetchImpl: store.fetchImpl, sleep: async () => {}, pollIntervalMs: 0, ...extra });

/** The names and contents in a stored zip, read from its central directory, CRCs checked. */
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assert.equal(buf.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    out[name] = data.toString('utf8');
    p += 46 + nameLen;
  }
  return out;
}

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
  // The listing: the short title, What's new from the CHANGELOG, the new logo; the rest kept.
  const base = put.listings['en-us'].baseListing;
  assert.equal(base.title, STORE_TITLE);
  assert.equal(base.releaseNotes, releaseNotesFor(CHANGELOG, '1.18.0'));
  assert.equal(base.description, 'Kept as it is.');
  assert.deepEqual(
    base.images.map((i) => [i.fileName, i.fileStatus, i.imageType]),
    [
      ['old-badge.png', 'PendingDelete', 'Icon'],
      ['shot.png', 'Uploaded', 'Screenshot'],
      ['tile-300.png', 'PendingUpload', 'Icon'],
    ],
  );
  // The zip holds exactly the package and the image the submission names.
  const blob = store.calls.find((c) => new URL(c.url).host === 'blob.test');
  assert.deepEqual(unzip(blob.init.body), { 'FATE 1.18.0.appx': 'fake appx', 'tile-300.png': 'png tile-300.png' });
});

test("What's new is the version's CHANGELOG entry in plain text", () => {
  assert.equal(
    releaseNotesFor(CHANGELOG, '1.18.0'),
    '• One FATE in Start. Windows had added a second shortcut; see the notes.\n• Sharper icons. The toolbar is crisper.',
  );
  assert.throws(() => releaseNotesFor(CHANGELOG, '1.19.0'), /no "## v1.19.0" section/);
  // Over the limit, the headlines alone.
  const long = `## v2.0.0\n${Array.from({ length: 12 }, (_, i) => `- **[New]** **Thing ${i}.** ${'word '.repeat(40)}`).join('\n')}\n`;
  const notes = releaseNotesFor(long, '2.0.0');
  assert.ok(notes.length <= RELEASE_NOTES_MAX);
  assert.equal(notes.split('\n')[0], '• Thing 0.');
  // The real CHANGELOG's current entries fit.
  const real = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.ok(releaseNotesFor(real, '1.17.1').length <= RELEASE_NOTES_MAX);
});

test('the poster and box art are replaced only where the listing already has them', () => {
  const images = [
    { fileName: 'tile-300.png', imageType: 'Icon', always: true },
    { fileName: 'box-2160x2160.png', imageType: 'StoreLogoSquare' },
    { fileName: 'poster-1440x2160.png', imageType: 'StoreLogo9x16' },
  ];
  const listings = { 'en-us': { baseListing: { images: [{ id: '9', fileName: 'old-box.png', fileStatus: 'Uploaded', imageType: 'StoreLogoSquare' }] } } };
  const { listings: next, files } = prepareListings(listings, { title: 'T', releaseNotes: 'N', images });
  assert.deepEqual(files.sort(), ['box-2160x2160.png', 'tile-300.png']);
  assert.deepEqual(next['en-us'].baseListing.images.map((i) => [i.fileName, i.fileStatus]), [
    ['old-box.png', 'PendingDelete'],
    ['tile-300.png', 'PendingUpload'],
    ['box-2160x2160.png', 'PendingUpload'],
  ]);
  assert.throws(() => prepareListings({}, { images }), /no Store listing/);
});

test('a listing-only run keeps the packages and uploads only the images', async () => {
  const store = fakeStore();
  const env = { ...ENV, VERSION: '1.17.0' };
  const result = await run(store, env, { appxPath: undefined, listingOnly: true, changelog: CHANGELOG });
  assert.equal(result.status, 'PreProcessing');
  const put = JSON.parse(store.calls.find((c) => c.key === `PUT /applications/${APP}/submissions/1152921504000000001`).init.body);
  assert.deepEqual(put.applicationPackages, lastPublished().applicationPackages);
  assert.equal(put.listings['en-us'].baseListing.releaseNotes, '• A new app icon. Older.');
  const blob = store.calls.find((c) => new URL(c.url).host === 'blob.test');
  assert.deepEqual(Object.keys(unzip(blob.init.body)), ['tile-300.png']);
});

test('a listing-only run for a version the Store does not have sends nothing and deletes the submission', async () => {
  const store = fakeStore();
  await assert.rejects(run(store, ENV, { appxPath: undefined, listingOnly: true }), /The Store's package is 1\.17\.0\.0, not 1\.18\.0\.0/);
  assert.ok(!store.keys().some((k) => k.startsWith('PUT')));
  assert.equal(store.keys().at(-1), `DELETE /applications/${APP}/submissions/1152921504000000001`);
});

test('a missing What\'s new or logo stops the run before any request', async () => {
  const store = fakeStore();
  await assert.rejects(run(store, ENV, { changelog: '# Changelog\n' }), /no "## v1.18.0" section/);
  await assert.rejects(run(store, ENV, { imageDir: join(tmpdir(), 'fate-no-such-dir') }), /Missing listing image tile-300\.png/);
  assert.equal(store.calls.length, 0);
});

test('the zip is a valid stored zip', () => {
  const zip = storedZip([
    { name: 'a.appx', data: Buffer.from('hello') },
    { name: 'tile-300.png', data: Buffer.alloc(70000, 7) },
  ]);
  const files = unzip(zip);
  assert.deepEqual(Object.keys(files), ['a.appx', 'tile-300.png']);
  if (zlib.crc32) assert.equal(crc32(Buffer.from('hello')), zlib.crc32(Buffer.from('hello')));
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
  assert.ok(!store.keys().some((k) => k.startsWith('PUT')), 'refused before anything is uploaded');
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
  assert.match(job, /\(needs\.build\.outputs\.release_tag != '' && !contains\(needs\.build\.outputs\.release_tag, '-'\) && needs\.publish\.result == 'success'/);
  assert.doesNotMatch(job, /\bnpm\b|\bnpx\b|setup-node/, 'nothing from the registry runs beside the secret');
  // A listing-only run never sends a package, and only a Run workflow asks for one.
  assert.match(job, /\|\| \(github\.event_name == 'workflow_dispatch' && inputs\.store_listing/);
  assert.match(job, /--listing-only --images dist\/store-art --changelog CHANGELOG\.md/);
  // The art the script reads is rendered by the build job and travels in the artifact.
  assert.match(wf.slice(0, start), /node scripts\/generate-store-art\.mjs/);
  assert.match(wf.slice(0, start), /dist-electron\/store-art\/\*\.png/);
  for (const line of job.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l))) {
    assert.match(line, /uses: actions\/(checkout|download-artifact)@[0-9a-f]{40} # v/, `pinned first-party action: ${line.trim()}`);
  }
  // Nowhere else in the file may name the Partner Center secrets.
  assert.doesNotMatch(wf.slice(0, start), /PARTNER_CENTER_|MSSTORE_APP_ID/);
});
