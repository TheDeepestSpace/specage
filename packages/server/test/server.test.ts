import { createHmac } from 'node:crypto';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { RealGitHub, ALLOWED } from '../src/github.js';
import { seal, unseal } from '../src/seal.js';
import { challengeText, verifySshsig, signupNamespace, SshsigError } from '../src/sshsig.js';
import { loadEnv } from '../src/env.js';
import { trailBranch } from '../src/github.js';
import { evaluateSetup } from '../src/setup.js';
import { FakeGitHub, ORIGIN, SPEC0, SoftAuthenticator, harness, sshKey } from './helpers.js';
import { generateKeyPairSync } from 'node:crypto';

const auth = () => new SoftAuthenticator(ORIGIN, 'specage.test');

describe('seal', () => {
  const key = Buffer.alloc(32, 1);
  it('round-trips', () => expect(unseal(key, seal(key, { a: 1 }))).toEqual({ a: 1 }));
  it('rejects tampering and wrong keys', () => {
    const t = seal(key, { a: 1 });
    const b = Buffer.from(t, 'base64url');
    b[b.length - 1] ^= 1;
    expect(unseal(key, b.toString('base64url'))).toBeNull();
    expect(unseal(Buffer.alloc(32, 2), t)).toBeNull();
    expect(unseal(key, 'garbage')).toBeNull();
    expect(unseal(key, undefined)).toBeNull();
  });
});

describe('SSHSIG (real ssh-keygen signatures)', () => {
  const k = sshKey();
  const ch = (over: Partial<{ host: string; expires: string }> = {}) =>
    challengeText({
      purpose: 'specage-signup',
      host: 'specage.test',
      nonce: 'a'.repeat(64),
      expires: new Date(Date.now() + 1e5).toISOString(),
      ...over,
    });
  const ns = signupNamespace('specage.test');
  const ok = (armored: string, message: string, namespace = ns, pub = k.pub) =>
    verifySshsig({ armored, message, namespace, ownerPubkey: pub });
  it('accepts a valid signature', () => {
    const m = ch();
    ok(k.sign(m, ns), m);
  });
  it('rejects a tampered message', () => {
    const m = ch();
    expect(() => ok(k.sign(m, ns), m + 'x')).toThrow(SshsigError);
  });
  it('rejects a wrong namespace', () => {
    const m = ch();
    expect(() => ok(k.sign(m, 'other@specage.test'), m)).toThrow(/namespace/);
  });
  it('rejects another key', () => {
    const m = ch();
    expect(() => ok(k.sign(m, ns), m, ns, sshKey().pub)).toThrow(/different key/);
  });
  it('rejects garbage', () => expect(() => ok('nope', ch())).toThrow(SshsigError));
});

describe('signup and passkeys', () => {
  it('opens only via the owner key, once, and /signup disappears', async () => {
    const h = harness();
    const a = auth();
    expect((await h.signup(a)).status).toBe(200);
    expect((await h.req('GET', '/signup', undefined, { accept: 'application/json' })).status).toBe(
      404,
    );
    expect((await h.req('POST', '/auth/signup/verify', { signature: 'x' })).status).toBe(404);
    expect((await h.req('GET', '/api/me')).status).toBe(200);
  });
  it('rejects a signature from a different key', async () => {
    const h = harness();
    const ch = (await (
      await h.req('GET', '/signup', undefined, { accept: 'application/json' })
    ).json()) as any;
    const r = await h.req('POST', '/auth/signup/verify', {
      signature: sshKey().sign(ch.challenge, ch.namespace),
    });
    expect(r.status).toBe(400);
    expect((await h.req('POST', '/auth/register/options', {})).status).toBe(403);
  });
  it('rejects a tampered challenge, wrong namespace and an expired challenge', async () => {
    let t = Date.now();
    const h = harness({ now: () => t });
    const ch = (await (
      await h.req('GET', '/signup', undefined, { accept: 'application/json' })
    ).json()) as any;
    expect(
      (
        await h.req('POST', '/auth/signup/verify', {
          signature: h.key.sign(ch.challenge + ' ', ch.namespace),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.req('POST', '/auth/signup/verify', {
          signature: h.key.sign(ch.challenge, 'x@specage.test'),
        })
      ).status,
    ).toBe(400);
    t += 6 * 60_000;
    const r = await h.req('POST', '/auth/signup/verify', {
      signature: h.key.sign(ch.challenge, ch.namespace),
    });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toMatch(/expired/);
  });
  it('rejects a replayed nonce', async () => {
    const h = harness();
    const ch = (await (
      await h.req('GET', '/signup', undefined, { accept: 'application/json' })
    ).json()) as any;
    const sig = h.key.sign(ch.challenge, ch.namespace);
    const cookie = h.jar.get('specage_signup')!;
    expect((await h.req('POST', '/auth/signup/verify', { signature: sig })).status).toBe(200);
    h.jar.set('specage_signup', cookie); // attacker replays the old cookie + signature
    const r = await h.req('POST', '/auth/signup/verify', { signature: sig });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toMatch(/already used/);
  });
  it('only one passkey can be registered from the window', async () => {
    const h = harness();
    expect((await h.signup(auth())).status).toBe(200);
    expect((await h.req('POST', '/auth/register/options', {})).status).toBe(403);
  });
  it('login works; unknown credential rejected', async () => {
    const h = harness();
    const a = auth();
    await h.signup(a);
    await h.req('POST', '/auth/logout', {});
    expect((await h.req('GET', '/api/me')).status).toBe(401);
    expect((await h.login(a)).status).toBe(200);
    expect((await h.req('GET', '/api/me')).status).toBe(200);
    const other = auth();
    const opts = await (await h.req('POST', '/auth/login/options', {})).json();
    expect((await h.req('POST', '/auth/login/verify', { response: other.get(opts) })).status).toBe(
      401,
    );
  });
  it('rejects a signature-counter regression', async () => {
    const h = harness();
    const a = auth();
    await h.signup(a);
    expect((await h.login(a, 5)).status).toBe(200);
    expect((await h.login(a, 3)).status).toBe(401);
    expect((await h.login(a, 5)).status).toBe(401);
    expect((await h.login(a, 6)).status).toBe(200);
  });
  it('tolerates authenticators that always report counter 0', async () => {
    const h = harness();
    const a = auth();
    await h.signup(a);
    expect((await h.login(a, 0)).status).toBe(200);
    expect((await h.login(a, 0)).status).toBe(200);
  });
  it('add-device link is single use and needs step-up to mint', async () => {
    let t = Date.now();
    const h = harness({ now: () => t });
    const a = auth();
    await h.signup(a);
    const link = (await (await h.req('POST', '/auth/device/link', {})).json()) as any;
    const token = link.url.split('#')[1];
    t += 6 * 60_000;
    expect((await h.req('POST', '/auth/device/link', {})).status).toBe(403); // stale step-up
    await h.login(a);
    expect((await h.req('POST', '/auth/device/link', {})).status).toBe(200);
    const h2 = { ...h, jar: new Map<string, string>() };
    void h2;
    expect((await h.req('POST', '/auth/device/redeem', { token })).status).toBe(200);
    expect((await h.req('POST', '/auth/device/redeem', { token })).status).toBe(403);
    t += 11 * 60_000;
    const l2 = (await (await h.req('POST', '/auth/device/link', {})).json()) as any;
    void l2;
  });
});

describe('planner dispatch', () => {
  it('fires dispatch_agent once per successful save, with the range and no issue/pr', async () => {
    const h = harness();
    await h.signup(auth());
    const base = h.github.head().sha;
    h.github.cursor = base;
    const r = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New @n;\n',
      base_sha: base,
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.planner).toBe('dispatched');
    expect(h.github.dispatches).toHaveLength(1);
    const { intern, workflow, dispatch } = h.github.dispatches[0] as any;
    expect([intern, workflow]).toEqual(['o/the-intern', 'dispatcher.yml']);
    expect(dispatch.context).toMatchObject({
      kind: 'planner',
      project: 'r',
      before: base,
      after: j.head_sha,
    });
    expect(dispatch.issue).toBeUndefined();
    expect(dispatch.pr).toBeUndefined();
    expect(dispatch.callback).toEqual({ repo: 'o/specage', workflow: 'callback.yml' });
    // a stale save and a lint failure dispatch nothing
    await h.req('PUT', '/api/r/o/r/spec', { content: SPEC0, base_sha: base });
    await h.req('PUT', '/api/r/o/r/spec', { content: 'a @x; b @x;\n', base_sha: j.head_sha });
    expect(h.github.dispatches).toHaveLength(1);
  });
  it('pins backend/model from the planner agent block, following spec edits', async () => {
    const h = harness();
    await h.signup(auth());
    const spec = (m: string) =>
      `planner agent { @backend = claude; @model = ${m}; is dispatched; };\n`;
    let base = h.github.head().sha;
    let r = await h.req('PUT', '/api/r/o/r/spec', {
      content: spec('claude-opus-5-5'),
      base_sha: base,
    });
    expect(r.status).toBe(200);
    base = ((await r.json()) as any).head_sha;
    r = await h.req('PUT', '/api/r/o/r/spec', {
      content: spec('claude-sonnet-5-5'),
      base_sha: base,
    });
    expect(r.status).toBe(200);
    const d = h.github.dispatches.map((x: any) => x.dispatch);
    expect(d[0]).toMatchObject({ backend: 'claude', model: 'claude-opus-5-5' });
    expect(d[1]).toMatchObject({ backend: 'claude', model: 'claude-sonnet-5-5' });
  });
  it('omits model when the spec declares none', async () => {
    const h = harness();
    await h.signup(auth());
    await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New @n;\n',
      base_sha: h.github.head().sha,
    });
    expect((h.github.dispatches[0].dispatch as any).model).toBeUndefined();
  });
  it('keeps the save when the dispatch fails', async () => {
    const h = harness();
    await h.signup(auth());
    h.github.dispatchError = new Error('boom');
    const r = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New @n;\n',
      base_sha: h.github.head().sha,
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).planner).toBe('failed');
  });
});

describe('CSRF', () => {
  it('rejects missing/mismatched origin, missing header, bad token', async () => {
    const h = harness();
    await h.signup(auth());
    const body = { content: SPEC0, base_sha: h.github.head().sha };
    expect(
      (await h.req('PUT', '/api/r/o/r/spec', body, { origin: 'https://evil.test' })).status,
    ).toBe(403);
    expect((await h.req('PUT', '/api/r/o/r/spec', body, { 'x-specage': '' })).status).toBe(403);
    expect((await h.req('PUT', '/api/r/o/r/spec', body, { 'x-csrf-token': 'nope' })).status).toBe(
      403,
    );
    expect((await h.req('PUT', '/api/r/o/r/spec', body)).status).toBe(200);
    expect(
      (await h.req('POST', '/auth/login/options', {}, { origin: 'https://evil.test' })).status,
    ).toBe(403);
  });
  it('sets hardening headers and secure cookies', async () => {
    const h = harness();
    const r = await h.req('GET', '/healthz');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('content-security-policy')).toContain("style-src 'self' 'unsafe-inline'");
    expect(r.headers.get('strict-transport-security')).toBeTruthy();
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    const s = await h.req('GET', '/signup', undefined, { accept: 'application/json' });
    const c = s.headers.getSetCookie()[0];
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/Secure/i);
    expect(c).toMatch(/SameSite=Strict/i);
  });
});

describe('API', () => {
  it('requires a session', async () => {
    const h = harness();
    for (const [m, p] of [
      ['GET', '/api/me'],
      ['GET', '/api/repos'],
      ['GET', '/api/r/o/r/spec'],
      ['POST', '/api/init'],
    ])
      expect((await h.req(m, p, m === 'POST' ? {} : undefined)).status).toBe(401);
  });
  it('reads spec and state; refuses repos without the App', async () => {
    const h = harness();
    await h.signup(auth());
    const s = (await (await h.req('GET', '/api/r/o/r/spec')).json()) as any;
    expect(s).toMatchObject({ content: SPEC0, path: 'r.specage' });
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    expect(st.trace.retired_ids).toEqual(['old.id']);
    expect((await h.req('GET', '/api/r/o/other/spec')).status).toBe(404);
    expect((await h.req('GET', '/api/r/o/..%2Fx/spec')).status).toBe(400);
  });
  it('state exposes invocations from the trail branch', async () => {
    const h = harness();
    await h.signup(auth());
    h.github.files['specages/r/trail:invocations.yaml'] = YAML.stringify({
      items: [{ id: 'i1', kind: 'ci_fixer', status: 'queued', nodes: ['a.b'] }],
    });
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    expect(st.invocations).toMatchObject([{ id: 'i1', kind: 'ci_fixer', status: 'queued' }]);
  });
  it('trail push webhook wakes SSE clients (realtime, no polling)', async () => {
    const h = harness();
    h.env.webhookSecret = 'hook-secret';
    await h.signup(auth());
    const res = await h.req('GET', '/api/r/o/r/events');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const read = async (re: RegExp) => {
      let got = '';
      while (!re.test(got)) got += dec.decode((await reader.read()).value);
      return got;
    };
    await read(/event: ready/);
    const hook = (ref: string, sig?: string) => {
      const body = JSON.stringify({ ref });
      const good = 'sha256=' + createHmac('sha256', 'hook-secret').update(body).digest('hex');
      return h.app.request('/hooks/trail', {
        method: 'POST',
        body,
        headers: { 'x-hub-signature-256': sig ?? good, 'content-type': 'application/json' },
      });
    };
    expect((await hook('refs/heads/specages/r/trail', 'sha256=bad')).status).toBe(401);
    expect((await hook('refs/heads/specages/r/trail')).status).toBe(200);
    await read(/event: trail/);
    await reader.cancel();
  });
  it('state exposes active_nodes for in_progress work with an active run', async () => {
    let skew = 0;
    const h = harness({ now: () => Date.now() + skew });
    await h.signup(auth());
    const gh = h.github;
    const hash = 'a'.repeat(12);
    const item = (id: string, pr: number, state: string) => ({
      id,
      issue: pr,
      pr,
      state,
      claims: { [`n-${id}`]: { hash, status: 'pending' } },
    });
    gh.files[`${'specages/r/trail'}:work.yaml`] = YAML.stringify({
      items: [
        item('w1', 1, 'in_progress'),
        item('w2', 2, 'in_progress'),
        item('w3', 3, 'in_review'),
      ],
    });
    const get = async () =>
      ((await (await h.req('GET', '/api/r/o/r/state')).json()) as any).active_nodes;
    gh.activePrs = [1, 3];
    expect(await get()).toEqual(['n-w1']);
    gh.activePrs = null; // runs unreadable: fall back to in_progress work items
    skew = 31_000;
    expect(await get()).toEqual(['n-w1', 'n-w2']);
  });
  it('save: 422 on lint errors, 409 on conflict, ok otherwise, author header', async () => {
    const h = harness();
    await h.signup(auth());
    const base = h.github.head().sha;
    const bad = await h.req('PUT', '/api/r/o/r/spec', { content: 'a @x; b @x;', base_sha: base });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as any).diagnostics[0].code).toBe('E003');
    expect(
      (await h.req('PUT', '/api/r/o/r/spec', { content: 'x @old.id;', base_sha: base })).status,
    ).toBe(422); // E004 via trace
    const ok = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New thing @shoot.new;\n',
      base_sha: base,
    });
    expect(ok.status).toBe(200);
    expect(h.github.lastMessage).toBe('spec: shoot.new');
    const stale = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'Other @shoot.other;\n',
      base_sha: base,
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).content).toContain('shoot.new');
  });
  it('comments: images are stored with the comment and validated', async () => {
    const h = harness();
    await h.signup(auth());
    const post = (b: unknown) => h.req('POST', '/api/r/o/r/comments', b);
    const png = { type: 'image/png', data: 'iVBORw0KGgo=' };
    const ok = await post({ op: 'create', node: 'shoot.cap', body: 'see', images: [png] });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).threads[0].comments[0].images).toEqual([png]);
    expect(h.github.files['specages/r/spec:comments.yaml']).toContain('iVBORw0KGgo=');
    const bad = (images: unknown) => post({ op: 'reply', thread: 't-0001', body: 'x', images });
    expect((await bad([{ type: 'image/svg+xml', data: 'AAAA' }])).status).toBe(400);
    expect((await bad([{ type: 'image/png', data: '<script>' }])).status).toBe(400);
    expect((await bad([{ type: 'image/png', data: 'A'.repeat(800000) }])).status).toBe(400);
    expect((await bad(Array(5).fill(png))).status).toBe(400);
    expect((await bad([png, png])).status).toBe(200);
  });
  it('comments: create, reply, resolve via spec-branch commits; agent events merge', async () => {
    const h = harness();
    await h.signup(auth());
    const post = (b: unknown) => h.req('POST', '/api/r/o/r/comments', b);
    const c = await post({ op: 'create', node: 'shoot.cap', body: 'why 30?' });
    expect(c.status).toBe(200);
    expect(h.github.lastMessage).toBe('comments: create on shoot.cap');
    expect(h.github.files['specages/r/spec:comments.yaml']).toContain('why 30?');
    expect((await post({ op: 'reply', thread: 't-0001', body: 'ok' })).status).toBe(200);
    expect((await post({ op: 'reply', thread: 'nope', body: 'ok' })).status).toBe(400);
    expect((await post({ op: 'create', node: 'nope', body: 'x' })).status).toBe(400);
    expect((await post({ op: 'create', node: 'shoot.cap', body: '' })).status).toBe(400);
    expect((await post({ op: 'bogus' })).status).toBe(400);
    h.github.files['specages/r/trail:thread-events.yaml'] =
      '- {thread: t-0001, kind: resolve, author: agent, at: 2999-01-01T00:00:00Z}\n';
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    expect(st.threads[0].comments).toHaveLength(2);
    expect(st.threads[0]).toMatchObject({ state: 'resolved', resolved_by: 'agent' });
    // the spec itself is untouched
    expect(h.github.head().spec).toBe(SPEC0);
    const noCsrf = await h.req(
      'POST',
      '/api/r/o/r/comments',
      { op: 'resolve', thread: 't-0001' },
      { 'x-specage': '' },
    );
    expect(noCsrf.status).toBe(403);
  });
  it('comments: never overwrites comments.yaml on a failed, empty or lossy read', async () => {
    const h = harness();
    await h.signup(auth());
    const post = (b: unknown) => h.req('POST', '/api/r/o/r/comments', b);
    const key = 'specages/r/spec:comments.yaml';
    expect((await post({ op: 'create', node: 'shoot.cap', body: 'one' })).status).toBe(200);
    const before = h.github.files[key];
    const commits = h.github.commits.length;
    // read failure aborts with 502, file untouched
    const getFile = h.github.getFile.bind(h.github);
    h.github.getFile = async (path: string, ref: string) => {
      if (path === 'comments.yaml') throw new Error('GitHub 500');
      return getFile(path, ref);
    };
    expect((await post({ op: 'create', node: 'shoot.cap', body: 'two' })).status).toBe(502);
    h.github.getFile = getFile;
    // empty / unparseable file is refused, not treated as "no threads"
    h.github.files[key] = '';
    expect((await post({ op: 'create', node: 'shoot.cap', body: 'two' })).status).toBe(422);
    h.github.files[key] = '{not: [a list';
    expect((await post({ op: 'create', node: 'shoot.cap', body: 'two' })).status).toBe(422);
    expect(h.github.files[key]).toBe('{not: [a list');
    h.github.files[key] = before;
    expect(h.github.commits.length).toBe(commits);
    // reads are pinned to the head sha we parent on, not the moving branch name
    const pinned = h.github.head().sha;
    expect((await post({ op: 'create', node: 'shoot.cap', body: 'three' })).status).toBe(200);
    expect(h.github.calls).toContain(`getFile comments.yaml@${pinned}`);
  });
  it('state returns threads from a real-shaped comments.yaml (open and resolved)', async () => {
    const h = harness();
    await h.signup(auth());
    // Shaped like a real file: ids, unquoted numeric-looking node_hash, open + resolved threads.
    h.github.files['specages/r/spec:comments.yaml'] = [
      'threads:',
      '  - id: t-0001',
      '    node: shoot.burst',
      '    node_hash: 000000000000',
      '    state: open',
      '    comments:',
      '      - {id: t-0001.1, author: owner, at: 2026-12-01T10:00:00Z, body: why a burst?}',
      '      - {id: t-0001.2, author: the-intern, at: 2026-12-01T11:00:00Z, body: spec says so}',
      '  - id: t-0002',
      '    node: shoot.cap',
      '    node_hash: 111111111111',
      '    state: resolved',
      '    resolved_by: owner',
      '    resolved_at: 2026-12-02T09:00:00Z',
      '    comments:',
      '      - {id: t-0002.1, author: owner, at: 2026-12-02T08:00:00Z, body: capped at 30?}',
      '  - id: t-0003',
      '    node: shoot.cap',
      '    node_hash: 111111111111',
      '    state: open',
      '    comments:',
      '      - {id: t-0003.1, author: owner, at: 2026-12-03T08:00:00Z, body: raise the cap}',
      '',
    ].join('\n');
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    expect(st.warnings).toEqual([]);
    expect(st.threads.map((t: any) => t.id)).toEqual(['t-0001', 't-0002', 't-0003']);
    expect(st.threads[0].node_hash).toBe('000000000000');
    const open = (node: string) =>
      st.threads.filter((t: any) => t.node === node && t.state === 'open').length;
    expect(open('shoot.burst')).toBe(1); // badge counts per node
    expect(open('shoot.cap')).toBe(1);
  });
  it('state surfaces an invalid comments.yaml as a warning instead of silently dropping threads', async () => {
    const h = harness();
    await h.signup(auth());
    h.github.files['specages/r/spec:comments.yaml'] = 'threads: 5';
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    expect(st.threads).toEqual([]);
    expect(st.warnings.join(' ')).toMatch(/comments\.yaml/);
    const r = await h.req('POST', '/api/r/o/r/comments', {
      op: 'create',
      node: 'shoot.cap',
      body: 'x',
    });
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).error).toMatch(/comments\.yaml is invalid: /);
  });
  it('questions: answers append to the thread on the trail branch; question stays open', async () => {
    const h = harness();
    await h.signup(auth());
    const key = 'specages/r/trail:questions.yaml';
    h.github.files[key] =
      '- {id: q-1, node: "", dispatch: d, kind: reconcile, text: "drop it?", state: open, issue: 7}\n';
    const post = (b: unknown) => h.req('POST', '/api/r/o/r/questions', b);
    expect((await post({ id: 'q-1', choice: 'keep', body: 'still needed' })).status).toBe(200);
    expect(h.github.lastMessage).toBe('questions: answer q-1');
    expect((await post({ id: 'q-1', body: 'and rename' })).status).toBe(200);
    expect((await post({ id: 'nope', body: 'x' })).status).toBe(400);
    expect((await post({ id: 'q-1' })).status).toBe(400);
    expect((await post({ id: 'q-1', choice: 'bogus' })).status).toBe(400);
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    expect(st.questions[0]).toMatchObject({ state: 'open', issue: 7, node: '' });
    expect(st.questions[0].thread.map((m: any) => m.body)).toEqual(['still needed', 'and rename']);
    expect(st.questions[0].thread[0].choice).toBe('keep');
    h.github.files[key] = h.github.files[key].replace('state: open', 'state: resolved');
    expect((await post({ id: 'q-1', body: 'late' })).status).toBe(400);
    const noCsrf = await h.req(
      'POST',
      '/api/r/o/r/questions',
      { id: 'q-1', body: 'x' },
      { 'x-specage': '' },
    );
    expect(noCsrf.status).toBe(403);
  });
  it('questions: every option type (colons, backticks, free text) round-trips', async () => {
    const h = harness();
    await h.signup(auth());
    const key = 'specages/r/trail:questions.yaml';
    const opts = [
      'yes: carry trace/claims, retire `s-43c9243d`',
      'no: keep `s-43c9243d` as is: separate node',
    ];
    h.github.files[key] = YAML.stringify(
      ['a', 'b', 'c', 'd', 'e'].map((x) => ({
        id: `q-${x}`,
        node: '',
        dispatch: 'd',
        kind: 'reconcile',
        text: 'Retire `s-43c9243d`: same thing?',
        options: opts,
        state: 'open',
      })),
    );
    const post = (b: unknown) => h.req('POST', '/api/r/o/r/questions', b);
    expect((await post({ id: 'q-a', choice: 'withdraw' })).status).toBe(200);
    expect((await post({ id: 'q-b', choice: 'keep' })).status).toBe(200);
    expect((await post({ id: 'q-c', body: opts[0] })).status).toBe(200);
    expect((await post({ id: 'q-d', body: opts[1] })).status).toBe(200);
    expect(
      (await post({ id: 'q-e', body: 'free: text with `ticks` and # hash\nline 2' })).status,
    ).toBe(200);
    const st = (await (await h.req('GET', '/api/r/o/r/state')).json()) as any;
    const bodies = st.questions.map((q: any) => q.thread[0].body);
    expect(bodies).toEqual([
      'Withdraw the issue.',
      'Keep the issue.',
      opts[0],
      opts[1],
      'free: text with `ticks` and # hash\nline 2',
    ]);
    expect(st.questions.every((q: any) => q.state === 'open')).toBe(true);
  });
  it('questions: expected failures are 4xx with a message; GitHub failures are 502', async () => {
    const h = harness();
    await h.signup(auth());
    const key = 'specages/r/trail:questions.yaml';
    const post = (b: unknown) => h.req('POST', '/api/r/o/r/questions', b);
    h.github.files[key] = '- {id: q-1, dispatch: d, kind: reconcile, text: t, state: open}\n';
    const long = await post({ id: 'q-1', body: 'x'.repeat(4001) });
    expect(long.status).toBe(400);
    expect(((await long.json()) as any).error).toMatch(/4000/);
    expect((await post({ id: 'q-1', body: 5 })).status).toBe(400);
    h.github.files[key] = '{not: [a list';
    expect((await post({ id: 'q-1', body: 'x' })).status).toBe(422);
    h.github.files[key] = '- {id: q-1, dispatch: d, kind: reconcile, text: t, state: open}\n';
    const getFile = h.github.getFile.bind(h.github);
    h.github.getFile = async (path: string, ref: string) => {
      if (path === 'questions.yaml') throw new Error('GitHub 502');
      return getFile(path, ref);
    };
    const r = await post({ id: 'q-1', body: 'x' });
    expect(r.status).toBe(502);
    expect(((await r.json()) as any).error).toMatch(/GitHub/);
  });
  it('a save commits to the spec branch and leaves the cursor alone', async () => {
    const h = harness();
    await h.signup(auth());
    const pv = (await (await h.req('GET', '/api/r/o/r/dispatch/preview')).json()) as any;
    expect(pv.cursor).toBeNull();
    expect(pv.diff.entries.map((e: any) => e.kind)).toEqual(['added', 'added']);
    const r = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New thing @shoot.new;\n',
      base_sha: pv.head_sha,
    });
    const j = (await r.json()) as any;
    expect(r.status).toBe(200);
    expect(j.dispatch).toBeUndefined();
    expect(h.github.cursor).toBeNull();
  });
  it('init: lists repos, previews, creates idempotently, needs step-up and the right repo', async () => {
    let t = Date.parse('2026-10-30T02:11:30Z');
    const h = harness({ now: () => t });
    const a = auth();
    await h.signup(a);
    const repos = (await (await h.req('GET', '/api/init/repos')).json()) as any[];
    expect(repos).toEqual([
      { repo: 'o/r', private: true, initialised: true },
      { repo: 'o/new', private: false, initialised: false },
    ]);
    const pv = (await (await h.req('POST', '/api/init/preview', { repo: 'o/new' })).json()) as any;
    expect(pv.branches.map((b: any) => b.action)).toEqual(['create', 'create']);
    expect(pv.warnings[0]).toMatch(/public/);
    expect(h.github.created).toEqual({}); // preview writes nothing
    expect((await h.req('POST', '/api/init/preview', { repo: 'o/nope' })).status).toBe(403);
    expect((await h.req('POST', '/api/init/preview', { repo: 'bad' })).status).toBe(400);
    expect(
      (await h.req('POST', '/api/init/preview', { repo: 'o/new', project: 'other' })).status,
    ).toBe(400);
    const ok = await h.req('POST', '/api/init', { repo: 'o/new', backend: 'claude' });
    expect(ok.status).toBe(200);
    const spec = h.github.created['specages/new/spec'];
    expect(Object.keys(spec)).toEqual(
      expect.arrayContaining([
        'new.specage',
        'GRAMMAR.md',
        '.specage/config.yaml',
        '.specage/policy.yaml',
        '.specage/PROTOCOL.md',
      ]),
    );
    expect(Object.keys(spec).some((f) => f.startsWith('.github/'))).toBe(false);
    expect(spec['.specage/config.yaml']).toContain('repo: o/new');
    expect(spec['.specage/config.yaml']).toContain('data_repo: o/specage-data');
    expect(spec['.specage/config.yaml']).not.toMatch(/\{\{/);
    expect(Object.keys(h.github.created['specages/new/trail'])).toEqual(
      expect.arrayContaining(['trace.yaml', 'work.yaml', 'questions.yaml']),
    );
    expect(h.github.labels).toEqual(['specage-dispatch', 'specage']);
    // idempotent: the existing project reports "exists" and nothing is overwritten
    const again = (await (await h.req('POST', '/api/init', { repo: 'o/new' })).json()) as any;
    expect(again.branches.map((b: any) => b.action)).toEqual(['exists', 'exists']);
    t += 6 * 60_000; // step-up stale
    expect((await h.req('POST', '/api/init', { repo: 'o/new' })).status).toBe(403);
  });
  it('init: missing Issues permission is a clear 403 and nothing is written', async () => {
    const h = harness();
    await h.signup(auth());
    h.github.noIssuesPermission = true;
    const r = await h.req('POST', '/api/init', { repo: 'o/new' });
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).error).toMatch(/Issues/);
    expect(h.github.created).toEqual({});
  });
  it('init routes need a session', async () => {
    const h = harness();
    expect((await h.req('GET', '/api/init/repos')).status).toBe(401);
    expect((await h.req('POST', '/api/init', { repo: 'o/new' })).status).toBe(401);
  });
  it('credentials: cannot delete the last passkey', async () => {
    const h = harness();
    await h.signup(auth());
    const list = (await (await h.req('GET', '/api/credentials')).json()) as any[];
    expect((await h.req('DELETE', `/api/credentials/${list[0].id}`)).status).toBe(409);
  });
  it('rate-limits writes per session', async () => {
    const h = harness();
    await h.signup(auth());
    let last = 200;
    for (let i = 0; i < 61; i++)
      last = (
        await h.req('PUT', '/api/r/o/r/spec', { content: SPEC0, base_sha: h.github.head().sha })
      ).status;
    expect(last).toBe(429);
  });
  it('never logs or returns secrets from the audit table', async () => {
    const h = harness();
    await h.signup(auth());
    expect(JSON.stringify(h.db.auditRows())).not.toContain('signature');
  });
});

describe('GitHub access', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  function mock() {
    const log: { method: string; path: string; auth: string; body?: any }[] = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const path = u.pathname + u.search;
      log.push({
        method: init.method ?? 'GET',
        path,
        auth: String((init.headers as any).authorization),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
      if (u.pathname.endsWith('/installation')) return j({ id: 42 });
      if (u.pathname === '/app/installations/42/access_tokens')
        return j({
          token: 'ghs_SECRET_TOKEN',
          expires_at: new Date(Date.now() + 3600e3).toISOString(),
        });
      if (u.pathname.includes('/contents/big.yaml'))
        return j({ content: '', encoding: 'none', sha: 'f'.repeat(40), size: 1_500_000 });
      if (u.pathname.includes('/contents/'))
        return j({ content: Buffer.from('hello').toString('base64') });
      if (u.pathname.endsWith(`/git/blobs/${'f'.repeat(40)}`))
        return j({ content: Buffer.from('threads: []\n').toString('base64'), encoding: 'base64' });
      if (
        u.pathname.includes('/git/ref/specage/dispatched/') ||
        u.pathname.includes('/specages/new/')
      )
        return j({}, 404);
      if (/\/git\/ref\/heads\/specages\/r\/(spec|trail)$/.test(u.pathname))
        return j({ object: { sha: 'a'.repeat(40) } });
      if (u.pathname.includes('/git/commits/')) return j({ tree: { sha: 't' } });
      if (u.pathname.endsWith('/git/blobs')) return j({ sha: 'b' });
      if (u.pathname.endsWith('/git/trees')) return j({ sha: 't2' });
      if (u.pathname.endsWith('/git/commits')) return j({ sha: 'c'.repeat(40) });
      if (/\/git\/refs\/heads\/specages\/r\/(spec|trail)$/.test(u.pathname)) return j({});
      if (u.pathname.endsWith('/git/refs')) return j({});
      if (u.pathname.includes('matching-refs/heads/specages/'))
        return j([{ ref: 'refs/heads/specages/r/spec' }, { ref: 'refs/heads/specages/r/trail' }]);
      if (u.pathname.includes('matching-refs')) return j([]);
      if (u.pathname === '/installation/repositories')
        return j({ repositories: [{ full_name: 'o/x', private: true, default_branch: 'main' }] });
      if (u.pathname === '/repos/o/x')
        return j({ full_name: 'o/x', private: true, default_branch: 'main' });
      if (u.pathname.endsWith('/labels')) return j({}, 201);
      return j({ message: 'unexpected' }, 500);
    };
    return {
      log,
      gh: new RealGitHub({
        dataRepo: 'o/specage-data',
        appId: '1',
        privateKey: pem,
        fetch: fetch as any,
      }),
    };
  }
  it('mints a data-repo-scoped, contents-only installation token and caches it', async () => {
    const { log, gh } = mock();
    await gh.getFile('a.specage', 'specages/r/spec');
    await gh.getFile('a.specage', 'specages/r/spec');
    const mints = log.filter((l) => l.path.endsWith('/access_tokens'));
    expect(mints).toHaveLength(1);
    expect(mints[0].body).toEqual({
      repositories: ['specage-data'],
      permissions: { contents: 'write' },
    });
  });
  it('getFile reads files over 1 MB via the git blob API (contents answers encoding "none")', async () => {
    const { log, gh } = mock();
    // GitHub's contents API returns `content: "", encoding: "none"` for 1-100 MB files; decoding
    // that as an empty file silently read a large comments.yaml as "no threads".
    expect(await gh.getFile('big.yaml', 'specages/r/spec')).toBe('threads: []\n');
    const blob = log.find((l) => l.path.includes('/git/blobs/'));
    expect(blob).toBeDefined();
    expect(ALLOWED.some((r) => r.method === 'GET' && r.re.test(blob!.path))).toBe(true);
  });
  it('every request made by every operation is on the allowlist', async () => {
    const { log, gh } = mock();
    await gh.assertInstalled();
    await gh.listProjects();
    await gh.getFile('dir/a.specage', 'a'.repeat(40));
    await gh.getRef('heads/specages/r/spec');
    await gh.getCursor('r');
    await gh.listInstallationRepos();
    await gh.getRepo('o/x');
    await gh.ensureLabels('o/x', ['specage']);
    await gh.createOrphanBranch('new', 'spec', { 'a.txt': 'x' }, 'm');
    await gh.commitSpec('r', {
      path: 'a.specage',
      content: 'x',
      message: 'm',
      parentSha: 'a'.repeat(40),
    });
    await gh.commitTrail('r', { path: 'questions.yaml', content: 'x', message: 'm' });
    expect(log.length).toBeGreaterThan(8);
    for (const l of log)
      expect(
        ALLOWED.some((r) => r.method === l.method && r.re.test(l.path)),
        `${l.method} ${l.path}`,
      ).toBe(true);
    const ref = log.find((l) => l.method === 'PATCH')!;
    expect(ref.body.force).toBe(false);
  });
  it('commit payloads carry no custom author/committer (attributed to the App bot)', async () => {
    const { log, gh } = mock();
    await gh.createOrphanBranch('new', 'spec', { 'a.txt': 'x' }, 'm');
    await gh.commitSpec('r', {
      path: 'a.specage',
      content: 'x',
      message: 'm',
      parentSha: 'a'.repeat(40),
    });
    const commits = log.filter((l) => l.method === 'POST' && l.path.endsWith('/git/commits'));
    expect(commits).toHaveLength(2);
    for (const c of commits) {
      expect(c.body).not.toHaveProperty('author');
      expect(c.body).not.toHaveProperty('committer');
    }
  });
  it('the request wrapper refuses anything off the allowlist', async () => {
    const { gh } = mock();
    await expect((gh as any).req('DELETE', '/repos/o/r', { kind: 'jwt' })).rejects.toThrow(
      /not allowlisted/,
    );
    await expect(
      (gh as any).req(
        'PATCH',
        '/repos/o/r/git/refs/heads/main',
        { kind: 'install', token: 't' },
        {},
      ),
    ).rejects.toThrow(/not allowlisted/);
    await expect(
      (gh as any).req(
        'PATCH',
        '/repos/o/specage-data/git/refs/heads/specages/r/other',
        { kind: 'install', token: 't' },
        {},
      ),
    ).rejects.toThrow(/not allowlisted/);
    await expect(
      (gh as any).req('DELETE', '/repos/o/r/issues/1', { kind: 'install', token: 't' }),
    ).rejects.toThrow(/not allowlisted/);
    await expect(
      (gh as any).req('PATCH', '/repos/o/r/git/refs/specage/dispatched/x/y', {
        kind: 'install',
        token: 't',
      }),
    ).rejects.toThrow(/not allowlisted/);
    await expect(
      (gh as any).req('PUT', '/repos/o/r/contents/x', { kind: 'install', token: 't' }, {}),
    ).rejects.toThrow(/not allowlisted/);
  });
  it('installation tokens never reach the client', async () => {
    const { gh } = mock();
    const h = harness();
    const bodies: string[] = [];
    const real = new FakeGitHub();
    void real;
    await h.signup(auth());
    // Drive every API route through a server backed by the token-minting client.
    const { createApp } = await import('../src/app.js');
    const app = createApp({ env: h.env, db: h.db, github: gh });
    const jar = [...h.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const hdr = {
      origin: ORIGIN,
      'x-specage': '1',
      'x-csrf-token': h.csrf,
      cookie: jar,
      'content-type': 'application/json',
    };
    for (const [m, p] of [
      ['GET', '/api/r/o/r/spec'],
      ['GET', '/api/r/o/r/state'],
      ['GET', '/api/r/o/r/dispatch/preview'],
      ['GET', '/api/me'],
      ['GET', '/api/credentials'],
    ]) {
      const r = await app.request(p, { method: m, headers: hdr });
      bodies.push(await r.text(), JSON.stringify([...r.headers]));
    }
    expect(bodies.join('\n')).not.toContain('ghs_SECRET_TOKEN');
  });
});

describe('env', () => {
  const base = {
    SESSION_SECRET: Buffer.alloc(32, 1).toString('base64'),
    OWNER_PUBKEY: 'x',
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY: 'k',
    PUBLIC_URL: 'https://x.fly.dev',
  };
  it('refuses DEV_GITHUB_TOKEN outside development', () => {
    expect(() => loadEnv({ ...base, DEV_GITHUB_TOKEN: 't' })).toThrow(/NODE_ENV=development/);
    expect(
      loadEnv({ ...base, NODE_ENV: 'development', DEV_GITHUB_TOKEN: 't' }).devGithubToken,
    ).toBe('t');
  });
  it('requires https and a 32 byte secret in production', () => {
    expect(() => loadEnv({ ...base, PUBLIC_URL: 'http://x.fly.dev' })).toThrow(/https/);
    expect(() => loadEnv({ ...base, SESSION_SECRET: 'AAAA' })).toThrow(/32 bytes/);
  });
});

describe('auto-merge setup detection', () => {
  const f = (allow_auto_merge: boolean | null, required_checks: string[] | null, partial = false) =>
    evaluateSetup({ allow_auto_merge, required_checks, partial });
  it('ready only when auto-merge is on and ci-gate is required', () => {
    expect(f(true, ['ci-gate', 'test'])).toMatchObject({ ready: true, fix: [] });
    expect(f(false, ['ci-gate'])).toMatchObject({
      auto_merge: 'missing',
      gate: 'ok',
      ready: false,
    });
    expect(f(true, ['test'])).toMatchObject({ auto_merge: 'ok', gate: 'missing', ready: false });
    expect(f(true, [])).toMatchObject({ gate: 'missing' });
  });
  it('unreadable settings are unverified, not missing', () => {
    expect(f(null, null)).toMatchObject({ auto_merge: 'unverified', gate: 'unverified' });
    expect(f(true, ['test'], true).gate).toBe('unverified'); // only one of protection/rulesets readable
    expect(f(true, ['ci-gate'], true).gate).toBe('ok');
    expect(f(null, null).fix).toHaveLength(2);
  });
  it('GET /api/r/:o/:r/setup reflects GitHub and degrades to unverified on errors', async () => {
    const h = harness();
    await h.signup(auth());
    h.github.mergeFacts = { allow_auto_merge: false, required_checks: ['test'] };
    expect(await (await h.req('GET', '/api/r/o/r/setup')).json()).toMatchObject({
      auto_merge: 'missing',
      gate: 'missing',
      ready: false,
    });
    h.github.mergeFacts = { allow_auto_merge: true, required_checks: ['ci-gate'] };
    expect(await (await h.req('GET', '/api/r/o/r/setup')).json()).toMatchObject({ ready: true });
    h.github.getMergeFacts = async () => {
      throw new Error('boom');
    };
    expect(await (await h.req('GET', '/api/r/o/r/setup')).json()).toMatchObject({
      auto_merge: 'unverified',
      gate: 'unverified',
    });
  });

  it('serves project files only at a full commit sha', async () => {
    const h = harness();
    await h.signup(auth());
    const sha = 'a'.repeat(40);
    h.github.repoFiles.set(`o/r:${sha}:src/a.ts`, 'hello');
    const get = (q: string) => h.req('GET', `/api/r/o/r/file?${q}`);
    expect(await (await get(`path=src/a.ts&commit=${sha}`)).json()).toEqual({ content: 'hello' });
    expect((await get('path=src/a.ts&commit=main')).status).toBe(400);
    expect((await get(`path=../x&commit=${sha}`)).status).toBe(400);
    expect((await get(`path=src/b.ts&commit=${sha}`)).status).toBe(404);
  });
});

describe('planner invocation check-in', () => {
  it('adds an inv-* id to the context and a queued card on the changed nodes', async () => {
    const h = harness();
    await h.signup(auth());
    const base = h.github.head().sha;
    h.github.cursor = base;
    const r = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New @n;\n',
      base_sha: base,
    });
    expect(r.status).toBe(200);
    const ctx = (h.github.dispatches[0].dispatch as any).context;
    expect(ctx.invocation).toMatch(/^inv-/);
    expect(ctx.invocation_kind).toBe('planner');
    const y = YAML.parse(h.github.files[`${trailBranch('r')}:invocations.yaml`]);
    expect(y.items).toHaveLength(1);
    expect(y.items[0]).toMatchObject({ id: ctx.invocation, kind: 'planner', status: 'queued' });
    expect(y.items[0].nodes).toContain('n');
  });
  it('still dispatches when the check-in fails', async () => {
    const h = harness();
    await h.signup(auth());
    const base = h.github.head().sha;
    h.github.cursor = base;
    h.github.commitTrail = async () => {
      throw new Error('boom');
    };
    const r = await h.req('PUT', '/api/r/o/r/spec', {
      content: SPEC0 + 'New @n;\n',
      base_sha: base,
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).planner).toBe('dispatched');
    expect(h.github.dispatches).toHaveLength(1);
  });
});
