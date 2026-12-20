import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { Hono, type Context, type Next } from 'hono';
import { streamSSE } from 'hono/streaming';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import {
  ConfigSchema,
  diff,
  hasErrors,
  lint,
  parse,
  parseState,
  parseComments,
  parseExamples,
  stringifyComments,
  mergeThreads,
  applyOp,
  assertAppendOnly,
  CommentError,
  flatten,
  buildPlannerDispatch,
  resolvePlannerAgent,
  changedNodeIds,
  upsertInvocation,
  parseYaml,
  QuestionsSchema,
  answerQuestion,
  QuestionError,
} from '@specage/core';
import YAML from 'yaml';
import type { Db } from './db.js';
import type { Env } from './env.js';
import {
  Conflict,
  NotFound,
  PermissionError,
  specBranch,
  trailBranch,
  type GitHub,
} from './github.js';
import { evaluateSetup } from './setup.js';
import { BadInit, planInit, runInit } from './init.js';
import { safeEqual, seal, unseal } from './seal.js';
import {
  SIGNUP_PURPOSE,
  SshsigError,
  challengeText,
  parseChallenge,
  signupNamespace,
  verifySshsig,
  type SignupChallenge,
} from './sshsig.js';

const SESSION_MS = 12 * 3600_000;
const STEPUP_MS = 5 * 60_000;
const WINDOW_MS = 5 * 60_000;
const LINK_MS = 10 * 60_000;
const WRITES_PER_HOUR = 60;

interface Session {
  cid: string;
  issued: number;
  expires: number;
  csrf: string;
  stepup: number;
}

export interface Deps {
  env: Env;
  db: Db;
  github: GitHub;
  now?: () => number;
}

const COMMENTS_FILE = 'comments.yaml';

export function createApp({ env, db, github, now = Date.now }: Deps) {
  const app = new Hono();
  const rpID = env.host;
  const rpName = 'specage';
  const userID = new TextEncoder().encode('specage-owner');
  const writes = new Map<string, number[]>();

  const cookieOpts = (maxAgeSec?: number) => ({
    httpOnly: true,
    secure: env.secureCookies,
    sameSite: 'Strict' as const,
    path: '/',
    ...(maxAgeSec ? { maxAge: maxAgeSec } : {}),
  });
  const put = (c: Context, name: string, v: unknown, sec: number) =>
    setCookie(c, name, seal(env.sessionSecret, v), cookieOpts(sec));
  const take = <T>(c: Context, name: string): T | null =>
    unseal<T>(env.sessionSecret, getCookie(c, name));
  const getSession = (c: Context): Session | null => {
    const s = take<Session>(c, 'specage_session');
    return s && s.expires > now() && db.cred(s.cid) ? s : null;
  };
  const setSession = (c: Context, s: Session) =>
    put(c, 'specage_session', s, Math.ceil((s.expires - now()) / 1000));
  const newSession = (cid: string): Session => ({
    cid,
    issued: now(),
    expires: now() + SESSION_MS,
    csrf: randomBytes(24).toString('base64url'),
    stepup: now(),
  });

  // ---- headers (every response) ----
  app.use('*', async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        // CodeMirror (style-mod) injects <style> elements at runtime
        "style-src 'self' 'unsafe-inline'",
        "connect-src 'self'",
        "img-src 'self' data: https://*.githubusercontent.com https://github.com",
        "media-src 'self' https://*.githubusercontent.com",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self' https://github.com",
      ].join('; '),
    );
    if (env.secureCookies)
      h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('Cache-Control', 'no-store');
  });

  // Log route/status only. Never bodies, cookies or tokens.
  app.use('*', async (c, next) => {
    await next();
    if (!env.dev || process.env.SPECAGE_LOG)
      console.log(`${c.req.method} ${new URL(c.req.url).pathname} ${c.res.status}`);
  });

  // ---- CSRF: Origin + custom header on every non-GET; session token on authenticated routes ----
  app.use('*', async (c, next) => {
    const m = c.req.method;
    if (m === 'GET' || m === 'HEAD') return next();
    if (new URL(c.req.url).pathname === '/hooks/trail') return next(); // GitHub webhook: HMAC-signed instead
    if (c.req.header('origin') !== env.publicUrl) return c.json({ error: 'bad origin' }, 403);
    if (c.req.header('x-specage') !== '1')
      return c.json({ error: 'missing X-Specage header' }, 403);
    const p = new URL(c.req.url).pathname;
    const sessionBound = p.startsWith('/api/') || ['/auth/logout', '/auth/device/link'].includes(p);
    if (sessionBound) {
      const s = getSession(c);
      if (s && !safeEqual(c.req.header('x-csrf-token') ?? '', s.csrf))
        return c.json({ error: 'bad csrf token' }, 403);
    }
    return next();
  });

  const requireSession = async (c: Context, next: Next) => {
    const s = getSession(c);
    if (!s) return c.json({ error: 'unauthenticated' }, 401);
    c.set('session' as never, s as never);
    return next();
  };
  const sess = (c: Context) => c.get('session' as never) as Session;
  const requireStepUp = (c: Context): Response | null =>
    now() - sess(c).stepup > STEPUP_MS ? c.json({ error: 'step-up required' }, 403) : null;

  app.get('/healthz', (c) => c.text('ok'));

  // ---- sign-up gated by the owner's SSH key ----
  app.get('/signup', (c) => {
    if (db.credCount() > 0) return c.notFound();
    if (!(c.req.header('accept') ?? '').includes('application/json')) return serveIndex(c);
    const ch: SignupChallenge = {
      purpose: SIGNUP_PURPOSE,
      host: env.host,
      nonce: randomBytes(32).toString('hex'),
      expires: new Date(now() + WINDOW_MS).toISOString(),
    };
    const text = challengeText(ch);
    put(c, 'specage_signup', { text }, WINDOW_MS / 1000);
    return c.json({
      challenge: text,
      namespace: signupNamespace(env.host),
      command: `ssh-keygen -Y sign -f ~/.ssh/id_ed25519 -n ${signupNamespace(env.host)} challenge.txt`,
    });
  });

  app.post('/auth/signup/verify', async (c) => {
    if (db.credCount() > 0) return c.notFound();
    const body = await c.req.json().catch(() => ({}));
    const st = take<{ text: string }>(c, 'specage_signup');
    const ch = st && parseChallenge(st.text);
    const fail = (m: string) => {
      db.audit('signup', null, `fail: ${m}`);
      return c.json({ error: m }, 400);
    };
    if (!st || !ch) return fail('no challenge (load /signup first)');
    if (ch.host !== env.host) return fail('wrong host');
    if (Date.parse(ch.expires) < now()) return fail('challenge expired');
    if (db.nonceUsed(ch.nonce)) return fail('challenge already used');
    try {
      verifySshsig({
        armored: String(body.signature ?? ''),
        message: st.text,
        namespace: signupNamespace(env.host),
        ownerPubkey: env.ownerPubkey,
      });
    } catch (e) {
      return fail(e instanceof SshsigError ? e.message : 'bad signature');
    }
    if (!db.consumeNonce(ch.nonce)) return fail('challenge already used');
    deleteCookie(c, 'specage_signup', { path: '/' });
    put(c, 'specage_reg', { mode: 'signup', exp: now() + WINDOW_MS }, WINDOW_MS / 1000);
    db.audit('signup', null, 'owner key verified');
    return c.json({ ok: true });
  });

  // ---- passkey registration (signup window or add-device link) ----
  const regWindow = (c: Context): { mode: 'signup' | 'device' } | null => {
    const r = take<{ mode: 'signup' | 'device'; exp: number }>(c, 'specage_reg');
    if (!r || r.exp < now()) return null;
    if (r.mode === 'signup' && db.credCount() > 0) return null;
    return r;
  };

  app.post('/auth/register/options', async (c) => {
    if (!regWindow(c)) return c.json({ error: 'registration not open' }, 403);
    const opts = await generateRegistrationOptions({
      rpName,
      rpID,
      userName: 'owner',
      userID,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: db.creds().map((x) => ({ id: x.id })),
    });
    put(
      c,
      'specage_wa',
      { challenge: opts.challenge, purpose: 'register', exp: now() + WINDOW_MS },
      WINDOW_MS / 1000,
    );
    return c.json(opts);
  });

  app.post('/auth/register/verify', async (c) => {
    const w = regWindow(c);
    const wa = take<{ challenge: string; purpose: string; exp: number }>(c, 'specage_wa');
    if (!w || !wa || wa.purpose !== 'register' || wa.exp < now())
      return c.json({ error: 'registration not open' }, 403);
    const body = await c.req.json().catch(() => ({}));
    let v;
    try {
      v = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: wa.challenge,
        expectedOrigin: env.publicUrl,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch (e: any) {
      db.audit('register', null, `fail: ${e.message}`);
      return c.json({ error: 'registration failed' }, 400);
    }
    if (!v.verified || !v.registrationInfo) return c.json({ error: 'registration failed' }, 400);
    const info = v.registrationInfo;
    // one passkey only for the owner-key window; re-check atomically with the insert
    const insert = db.raw.transaction(() => {
      if (w.mode === 'signup' && db.credCount() > 0) throw new Error('already registered');
      db.addCred({
        id: info.credential.id,
        public_key: Buffer.from(info.credential.publicKey),
        counter: info.credential.counter,
        transports: JSON.stringify(info.credential.transports ?? []),
        created: now(),
        label:
          String(body.label ?? '').slice(0, 60) ||
          (w.mode === 'signup' ? 'first passkey' : 'device'),
      });
    });
    try {
      insert();
    } catch {
      return c.json({ error: 'registration closed' }, 403);
    }
    deleteCookie(c, 'specage_reg', { path: '/' });
    deleteCookie(c, 'specage_wa', { path: '/' });
    setSession(c, newSession(info.credential.id));
    db.audit('register', null, w.mode);
    return c.json({ ok: true });
  });

  // ---- login / step-up ----
  app.post('/auth/login/options', async (c) => {
    const creds = db.creds();
    if (!creds.length) return c.json({ error: 'no passkeys registered' }, 404);
    const opts = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      allowCredentials: creds.map((x) => ({ id: x.id })),
    });
    put(
      c,
      'specage_wa',
      { challenge: opts.challenge, purpose: 'login', exp: now() + WINDOW_MS },
      WINDOW_MS / 1000,
    );
    return c.json(opts);
  });

  app.post('/auth/login/verify', async (c) => {
    const wa = take<{ challenge: string; purpose: string; exp: number }>(c, 'specage_wa');
    if (!wa || wa.purpose !== 'login' || wa.exp < now())
      return c.json({ error: 'no login in progress' }, 400);
    const body = await c.req.json().catch(() => ({}));
    const row = db.cred(String(body.response?.id ?? ''));
    if (!row) return c.json({ error: 'unknown credential' }, 401);
    try {
      const v = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: wa.challenge,
        expectedOrigin: env.publicUrl,
        expectedRPID: rpID,
        requireUserVerification: true,
        // the library rejects a counter regression whenever either side is non-zero
        credential: {
          id: row.id,
          publicKey: new Uint8Array(row.public_key),
          counter: row.counter,
          transports: JSON.parse(row.transports ?? '[]'),
        },
      });
      if (!v.verified) throw new Error('not verified');
      db.touchCred(row.id, v.authenticationInfo.newCounter);
    } catch (e: any) {
      db.audit('login', null, `fail: ${e.message}`);
      return c.json({ error: 'login failed' }, 401);
    }
    deleteCookie(c, 'specage_wa', { path: '/' });
    const cur = getSession(c);
    const s = cur && cur.cid === row.id ? { ...cur, stepup: now() } : newSession(row.id);
    setSession(c, s);
    db.audit('login', null, 'ok');
    return c.json({ ok: true, csrf: s.csrf });
  });

  app.post('/auth/logout', (c) => {
    deleteCookie(c, 'specage_session', { path: '/' });
    return c.json({ ok: true });
  });

  // ---- add a device: link minted from a fresh session, redeemed on the new device ----
  app.post('/auth/device/link', requireSession, (c) => {
    const bad = requireStepUp(c);
    if (bad) return bad;
    const token = randomBytes(32).toString('base64url');
    db.addLink(createHash('sha256').update(token).digest('hex'), now() + LINK_MS);
    db.audit('device-link', null, 'minted');
    return c.json({ url: `${env.publicUrl}/add-device#${token}`, expires_in: LINK_MS / 1000 });
  });

  app.post('/auth/device/redeem', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const h = createHash('sha256')
      .update(String(body.token ?? ''))
      .digest('hex');
    if (!db.useLink(h)) return c.json({ error: 'link invalid, used or expired' }, 403);
    put(c, 'specage_reg', { mode: 'device', exp: now() + WINDOW_MS }, WINDOW_MS / 1000);
    return c.json({ ok: true });
  });

  // ---- API ----
  app.use('/api/*', requireSession);

  app.get('/api/me', (c) => {
    const s = sess(c);
    return c.json({
      label: db.cred(s.cid)?.label,
      expires: s.expires,
      csrf: s.csrf,
      stepup_valid_until: s.stepup + STEPUP_MS,
    });
  });

  app.get('/api/credentials', (c) =>
    c.json(
      db
        .creds()
        .map((x) => ({ id: x.id, label: x.label, created: x.created, last_used: x.last_used })),
    ),
  );

  app.delete('/api/credentials/:id', (c) => {
    const bad = requireStepUp(c);
    if (bad) return bad;
    if (db.credCount() <= 1) return c.json({ error: 'cannot delete the last passkey' }, 409);
    db.delCred(c.req.param('id'));
    db.audit('credential-delete', null, 'ok');
    return c.json({ ok: true });
  });

  // the UI lists project repos; each maps to specages/<repo-name>/{spec,trail} in the data repo
  app.get('/api/repos', async (c) => {
    const out: string[] = [];
    for (const p of await github.listProjects()) {
      const cfgText = await github.getFile('.specage/config.yaml', specBranch(p));
      if (cfgText === null) continue;
      const cfg = ConfigSchema.safeParse(YAML.parse(cfgText));
      if (cfg.success) out.push(cfg.data.repo ?? p);
    }
    return c.json(out);
  });

  // everything under /api/r/:owner/:repo: validated names, App installed on the data repo,
  // spec branch specages/<repo>/spec configured and claiming this project repo
  app.use('/api/r/:owner/:repo/*', async (c, next) => {
    const { owner, repo } = c.req.param();
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo))
      return c.json({ error: 'bad repo' }, 400);
    try {
      await github.assertInstalled();
      const cfgText = await github.getFile('.specage/config.yaml', specBranch(repo));
      if (cfgText === null) return c.json({ error: 'repo is not specage-enabled' }, 404);
      const cfg = ConfigSchema.safeParse(YAML.parse(cfgText));
      if (!cfg.success) return c.json({ error: 'invalid .specage/config.yaml' }, 422);
      if (cfg.data.repo && cfg.data.repo !== `${owner}/${repo}`)
        return c.json({ error: 'repo is not specage-enabled' }, 404);
      c.set('cfg' as never, cfg.data as never);
    } catch (e) {
      if (e instanceof NotFound)
        return c.json({ error: 'specage App is not installed on the data repo' }, 404);
      throw e;
    }
    return next();
  });
  const cfgOf = (c: Context) => c.get('cfg' as never) as ReturnType<typeof ConfigSchema.parse>;

  // auto-merge readiness (allow_auto_merge + ci-gate required); never fails the page: unreadable => unverified
  app.get('/api/r/:owner/:repo/setup', async (c) => {
    const { owner, repo } = c.req.param();
    try {
      const info = await github.getRepo(`${owner}/${repo}`);
      if (!info) return c.json(evaluateSetup({ allow_auto_merge: null, required_checks: null }));
      return c.json(evaluateSetup(await github.getMergeFacts(info.full_name, info.default_branch)));
    } catch {
      return c.json(evaluateSetup({ allow_auto_merge: null, required_checks: null }));
    }
  });

  app.get('/api/r/:owner/:repo/spec', async (c) => {
    const { repo } = c.req.param();
    const path = cfgOf(c).spec_file;
    const head = await github.getRef(`heads/${specBranch(repo)}`);
    const content = head && (await github.getFile(path, specBranch(repo)));
    if (!head || content === null) return c.json({ error: 'spec file not found' }, 404);
    return c.json({ content, head_sha: head, path });
  });

  // read-only source file of the project repo at a pinned commit (evidence code viewer)
  app.get('/api/r/:owner/:repo/file', async (c) => {
    const { owner, repo } = c.req.param();
    const path = c.req.query('path') ?? '';
    const sha = c.req.query('commit') ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha)) return c.json({ error: 'commit must be a full sha' }, 400);
    if (!path || path.startsWith('/') || path.split('/').some((x) => x === '..' || x === ''))
      return c.json({ error: 'bad path' }, 400);
    const content = await github.getRepoFile(`${owner}/${repo}`, path, sha);
    if (content === null) return c.json({ error: 'file not found or not readable' }, 404);
    return c.json({ content });
  });

  // "active agent" = open work item in_progress whose PR has a queued/in-progress workflow run;
  // when runs are unreadable, any in_progress work item counts. Cached 30s per repo.
  const activeCache = new Map<string, { at: number; prs: number[] | null }>();
  const activePrs = async (full: string): Promise<number[] | null> => {
    const hit = activeCache.get(full);
    if (hit && now() - hit.at < 30_000) return hit.prs;
    let prs: number[] | null = null;
    try {
      prs = await github.getActivePrs(full);
    } catch {
      /* unreadable: fall back */
    }
    activeCache.set(full, { at: now(), prs });
    return prs;
  };

  // ---- realtime: trail-branch commits (check-in/check-out of dispatches, etc.) push to open pages ----
  const listeners = new Map<string, Set<() => void>>();
  const notifyTrail = (project: string) => listeners.get(project)?.forEach((f) => f());
  // GitHub push webhook on the data repo; signed with TRAIL_WEBHOOK_SECRET. A push to
  // specages/<project>/trail wakes every SSE client watching <project>.
  app.post('/hooks/trail', async (c) => {
    const secret = env.webhookSecret;
    const body = await c.req.text();
    if (!secret) return c.json({ error: 'webhook not configured' }, 404);
    const want = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    if (!safeEqual(c.req.header('x-hub-signature-256') ?? '', want))
      return c.json({ error: 'bad signature' }, 401);
    let ref: string;
    try {
      ref = String(JSON.parse(body).ref ?? '');
    } catch {
      return c.json({ error: 'bad payload' }, 400);
    }
    const m = /^refs\/heads\/specages\/([\w.-]+)\/trail$/.exec(ref);
    if (m) notifyTrail(m[1]);
    return c.json({ ok: true });
  });
  app.get('/api/r/:owner/:repo/events', (c) => {
    const { repo } = c.req.param();
    return streamSSE(c, async (stream) => {
      let wake: (() => void) | undefined;
      let pending = false;
      const fire = () => {
        pending = true;
        wake?.();
      };
      const set = listeners.get(repo) ?? new Set();
      listeners.set(repo, set);
      set.add(fire);
      stream.onAbort(() => {
        set.delete(fire);
        wake?.();
      });
      await stream.writeSSE({ event: 'ready', data: '' });
      while (!stream.aborted) {
        if (!pending)
          await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(25_000)]);
        if (stream.aborted) break;
        if (pending) {
          pending = false;
          await stream.writeSSE({ event: 'trail', data: '' });
        } else await stream.writeSSE({ event: 'ping', data: '' });
      }
      set.delete(fire);
    });
  });

  app.get('/api/r/:owner/:repo/state', async (c) => {
    const { owner, repo } = c.req.param();
    const f = async (p: string) => {
      const t = await github.getFile(p, trailBranch(repo));
      return t === null ? undefined : parseYaml(t);
    };
    const { state, issues } = parseState({
      trace: await f('trace.yaml'),
      work: await f('work.yaml'),
      invocations: await f('invocations.yaml'),
      questions: await f('questions.yaml'),
      thread_events: await f('thread-events.yaml'),
    });
    const cm = parseComments(await github.getFile(COMMENTS_FILE, specBranch(repo)));
    if (cm.issues.length)
      console.error(`state ${owner}/${repo}: ${COMMENTS_FILE} invalid: ${cm.issues.join('; ')}`);
    const ex = parseExamples(await github.getFile('examples.yaml', trailBranch(repo)));
    const working = state.work.items.filter((w) => w.state === 'in_progress');
    const runs = working.length ? await activePrs(`${owner}/${repo}`) : [];
    const active_nodes = [
      ...new Set(
        working
          .filter((w) => runs === null || (w.pr !== null && runs.includes(w.pr)))
          .flatMap((w) => Object.keys(w.claims)),
      ),
    ];
    return c.json({
      ...state,
      active_nodes,
      examples: ex.examples,
      threads: mergeThreads(cm.threads, state.thread_events),
      report: null,
      warnings: [...issues.map((i) => `${i.file} ${i.message}`), ...ex.issues, ...cm.issues],
    });
  });

  const rateLimit = (c: Context): Response | null => {
    const s = sess(c);
    const k = `${s.cid}:${s.issued}`;
    const recent = (writes.get(k) ?? []).filter((t) => t > now() - 3600_000);
    if (recent.length >= WRITES_PER_HOUR)
      return c.json({ error: 'rate limit: 60 writes/hour' }, 429);
    recent.push(now());
    writes.set(k, recent);
    return null;
  };

  // Comment threads: one commit of comments.yaml on the spec branch per operation (same commit
  // path as a spec save). Retries on a moved branch since ops are commutative appends/flips.
  app.post('/api/r/:owner/:repo/comments', async (c) => {
    const { owner, repo } = c.req.param();
    const limited = rateLimit(c);
    if (limited) return limited;
    const op = await c.req.json().catch(() => null);
    if (
      !op ||
      typeof op.op !== 'string' ||
      !['create', 'reply', 'resolve', 'reopen'].includes(op.op)
    )
      return c.json({ error: 'bad op' }, 400);
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const clean =
      op.op === 'create'
        ? {
            op: 'create' as const,
            node: str(op.node),
            node_hash: '',
            body: str(op.body),
            images: op.images,
          }
        : op.op === 'reply'
          ? { op: 'reply' as const, thread: str(op.thread), body: str(op.body), images: op.images }
          : { op: op.op as 'resolve' | 'reopen', thread: str(op.thread) };
    const author = db.cred(sess(c).cid)?.label ?? 'owner';
    const path = cfgOf(c).spec_file;
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = await github.getRef(`heads/${specBranch(repo)}`);
      if (!head) return c.json({ error: 'spec not found' }, 404);
      const specText = (await github.getFile(path, specBranch(repo))) ?? '';
      const hashes: Record<string, string> = {};
      for (const n of flatten(parse(specText))) if (n.id) hashes[n.id] = n.hash;
      // Read pinned to `head` (same commit we parent on), never the moving branch name: a stale or
      // newer read must not be written back over the parent. A failed read aborts; only a 404 at
      // this exact commit means "no file yet", and an empty body is never treated as "no threads".
      let commentsText: string | null;
      try {
        commentsText = await github.getFile(COMMENTS_FILE, head);
      } catch (e) {
        return githubFailure(c, e, 'comment', `${owner}/${repo}`);
      }
      if (commentsText !== null && !commentsText.trim())
        return c.json({ error: 'comments.yaml is empty, refusing to overwrite' }, 422);
      const cur = parseComments(commentsText);
      if (cur.issues.length)
        return c.json({ error: `comments.yaml is invalid: ${cur.issues.join('; ')}` }, 422);
      let next;
      try {
        next = applyOp(cur.threads, clean, author, new Date(now()).toISOString(), hashes);
        assertAppendOnly(cur.threads, next);
      } catch (e) {
        if (e instanceof CommentError) return c.json({ error: e.message }, 400);
        throw e;
      }
      try {
        await github.commitSpec(repo, {
          path: COMMENTS_FILE,
          content: stringifyComments(next),
          message: `comments: ${clean.op}${'thread' in clean ? ` ${clean.thread}` : ` on ${clean.node}`}`,
          parentSha: head,
        });
        db.audit('comment', `${owner}/${repo}`, 'ok');
        const events = parseState({
          thread_events: await github
            .getFile('thread-events.yaml', trailBranch(repo))
            .then((t) => (t === null ? undefined : parseYaml(t))),
        }).state.thread_events;
        return c.json({ threads: mergeThreads(next, events) });
      } catch (e) {
        if (!(e instanceof Conflict)) throw e;
      }
    }
    db.audit('comment', `${owner}/${repo}`, '409');
    return c.json({ error: 'conflict, try again' }, 409);
  });

  // An unexpected storage failure: log the real error, tell the user it is upstream (502), not a bug in their request.
  const githubFailure = (c: Context, e: unknown, action: string, target: string) => {
    console.error(`${action} ${target}: ${e instanceof Error ? e.message : String(e)}`);
    db.audit(action, target, '502');
    return c.json({ error: 'could not save to the data repo (GitHub error), try again' }, 502);
  };

  // Planner questions: a human answer or follow-up is appended to the question's thread in
  // questions.yaml on the trail branch. The question stays open until the planner resolves it, and
  // the trail push makes the next planner run apply the answer.
  app.post('/api/r/:owner/:repo/questions', async (c) => {
    const { owner, repo } = c.req.param();
    const limited = rateLimit(c);
    if (limited) return limited;
    const op = await c.req.json().catch(() => null);
    if (!op || typeof op.id !== 'string') return c.json({ error: 'bad op' }, 400);
    if (op.choice !== undefined && op.choice !== 'withdraw' && op.choice !== 'keep')
      return c.json({ error: 'bad choice' }, 400);
    if (op.body !== undefined && typeof op.body !== 'string')
      return c.json({ error: 'body must be text' }, 400);
    const body: string | undefined = op.body;
    const author = db.cred(sess(c).cid)?.label ?? 'owner';
    for (let attempt = 0; attempt < 3; attempt++) {
      let cur;
      try {
        const text = await github.getFile('questions.yaml', trailBranch(repo));
        cur = QuestionsSchema.safeParse((text === null ? undefined : parseYaml(text)) ?? []);
      } catch (e) {
        return githubFailure(c, e, 'question', `${owner}/${repo}`);
      }
      if (!cur.success) return c.json({ error: 'questions.yaml is invalid' }, 422);
      let next;
      try {
        next = answerQuestion(
          cur.data,
          { id: op.id, choice: op.choice, body },
          author,
          new Date(now()).toISOString(),
        );
      } catch (e) {
        if (e instanceof QuestionError) return c.json({ error: e.message }, 400);
        throw e;
      }
      try {
        await github.commitTrail(repo, {
          path: 'questions.yaml',
          content: YAML.stringify(next),
          message: `questions: answer ${op.id}`,
        });
        db.audit('question', `${owner}/${repo}`, 'ok');
        return c.json({ questions: next });
      } catch (e) {
        if (e instanceof NotFound) return c.json({ error: 'trail branch not found' }, 404);
        if (!(e instanceof Conflict)) return githubFailure(c, e, 'question', `${owner}/${repo}`);
      }
    }
    db.audit('question', `${owner}/${repo}`, '409');
    return c.json({ error: 'conflict, try again' }, 409);
  });

  // Planner session for a saved spec commit: one dispatch_agent per successful save (a commit that lost
  // the race or failed lint never gets here). Failure is reported, not fatal: the spec is already committed
  // and the cursor stays put, so the next save's range (cursor..head) covers it.
  const checkInPlanner = async (
    path: string,
    project: string,
    id: string,
    before: string | null,
    after: string,
  ) => {
    let nodes: string[] = [];
    try {
      const old = before ? await github.getFile(path, before) : null;
      const cur = await github.getFile(path, after);
      nodes = changedNodeIds(parse(old ?? ''), parse(cur ?? ''));
    } catch {
      /* nodes are advisory; the card still shows */
    }
    for (let i = 0; i < 3; i++) {
      try {
        const text = await github.getFile('invocations.yaml', trailBranch(project));
        await github.commitTrail(project, {
          path: 'invocations.yaml',
          content: upsertInvocation(text, { id, kind: 'planner', status: 'queued', nodes }),
          message: `invocation: ${id} queued`,
        });
        return;
      } catch (e) {
        if (!(e instanceof Conflict)) throw e;
      }
    }
    throw new Error(`check-in of ${id} lost the race 3 times`);
  };

  const firePlanner = async (
    cfg: ReturnType<typeof ConfigSchema.parse>,
    owner: string,
    project: string,
    after: string,
  ): Promise<'dispatched' | 'failed'> => {
    try {
      const invocation = `inv-${randomUUID().slice(0, 8)}`;
      const before = await github.getCursor(project);
      // check-in first (queued until callback.yml checks it out) so a fast callback never precedes it;
      // best effort: a missing card must not block the dispatch
      try {
        await checkInPlanner(cfg.spec_file, project, invocation, before, after);
      } catch (e) {
        console.error(
          `planner check-in ${owner}/${project} ${invocation}: ${(e as Error).message}`,
        );
      }
      let agent: { backend?: string; model?: string } = {};
      try {
        agent = resolvePlannerAgent(parse((await github.getFile(cfg.spec_file, after)) ?? ''));
      } catch {
        /* unreadable spec: fall back to config */
      }
      const dispatch = buildPlannerDispatch({
        repo: cfg.repo ?? `${owner}/${project}`,
        data_repo: cfg.data_repo ?? env.dataRepo,
        specage_repo: env.specageRepo,
        prompt_ref: 'main',
        project,
        before,
        after,
        backend: agent.backend ?? cfg.intern.backend,
        ...(agent.model ? { model: agent.model } : {}),
        invocation,
      });
      await github.dispatchAgent(cfg.intern.repo, cfg.intern.workflow, dispatch);
      db.audit('planner', `${owner}/${project}`, 'ok');
      return 'dispatched';
    } catch (e) {
      console.error(`planner dispatch ${owner}/${project}: ${(e as Error).message}`);
      db.audit('planner', `${owner}/${project}`, 'failed');
      return 'failed';
    }
  };

  app.put('/api/r/:owner/:repo/spec', async (c) => {
    const { owner, repo } = c.req.param();
    const limited = rateLimit(c);
    if (limited) return limited;
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.content !== 'string' || typeof body.base_sha !== 'string')
      return c.json({ error: 'content and base_sha required' }, 400);
    if (body.content.length > 1_000_000) return c.json({ error: 'too large' }, 413);
    const path = cfgOf(c).spec_file;
    const spec = parse(body.content);
    let retired: string[] = [];
    try {
      const t = await github.getFile('trace.yaml', trailBranch(repo));
      if (t) retired = parseState({ trace: parseYaml(t) }).state.trace.retired_ids;
    } catch {
      /* state is advisory for lint */
    }
    const diags = lint(spec, { retiredIds: retired, source: body.content });
    if (hasErrors(diags)) {
      db.audit('save', `${owner}/${repo}`, '422');
      return c.json({ diagnostics: diags }, 422);
    }
    const head = await github.getRef(`heads/${specBranch(repo)}`);
    const remote = (await github.getFile(path, specBranch(repo))) ?? '';
    if (head !== body.base_sha) {
      db.audit('save', `${owner}/${repo}`, '409');
      return c.json({ error: 'conflict', head_sha: head, content: remote }, 409);
    }
    const d = diff(parse(remote), spec);
    const ids = d.entries
      .flatMap((e) => ('ids' in e ? e.ids : 'id' in e ? [e.id] : []))
      .slice(0, 3);
    const message = `spec: ${ids.length ? ids.join(', ') : 'update'}${d.entries.length > 3 ? ` (+${d.entries.length - 3} more)` : ''}`;
    try {
      const sha = await github.commitSpec(repo, {
        path,
        content: body.content,
        message,
        parentSha: head!,
      });
      db.audit('save', `${owner}/${repo}`, 'ok');
      const planner = await firePlanner(cfgOf(c), owner, repo, sha);
      return c.json({ head_sha: sha, diagnostics: diags, planner });
    } catch (e) {
      if (e instanceof Conflict) {
        db.audit('save', `${owner}/${repo}`, '409');
        return c.json(
          {
            error: 'conflict',
            head_sha: await github.getRef(`heads/${specBranch(repo)}`),
            content: (await github.getFile(path, specBranch(repo))) ?? '',
          },
          409,
        );
      }
      throw e;
    }
  });

  app.get('/api/r/:owner/:repo/dispatch/preview', async (c) => {
    const { repo } = c.req.param();
    const path = cfgOf(c).spec_file;
    const head = await github.getRef(`heads/${specBranch(repo)}`);
    const headText = head ? await github.getFile(path, specBranch(repo)) : null;
    if (!head || headText === null) return c.json({ error: 'spec file not found' }, 404);
    const cursor = await github.getCursor(repo);
    const old = cursor ? await github.getFile(path, cursor) : null;
    const d = diff(old === null ? { roots: [], diagnostics: [] } : parse(old), parse(headText));
    return c.json({ cursor, head_sha: head, diff: d, nodes: flatten(parse(headText)).length });
  });

  // ---- project init (owner session; the App installation token does the work) ----
  const initEnv = {
    dataRepo: env.dataRepo,
    internRepo: env.internRepo,
    uiUrl: env.publicUrl,
  };
  const initError = (c: Context, e: unknown) => {
    if (e instanceof BadInit) return c.json({ error: e.message }, 400);
    if (e instanceof PermissionError) return c.json({ error: e.message }, 403);
    throw e;
  };
  app.get('/api/init/repos', async (c) => {
    try {
      await github.assertInstalled();
      const taken = new Set(await github.listProjects());
      const repos = (await github.listInstallationRepos())
        .filter((r) => r.full_name !== env.dataRepo)
        .map((r) => ({
          repo: r.full_name,
          private: r.private,
          initialised: taken.has(r.full_name.split('/')[1]),
        }));
      return c.json(repos);
    } catch (e) {
      if (e instanceof NotFound)
        return c.json({ error: 'specage App is not installed on the data repo' }, 404);
      return initError(c, e);
    }
  });
  app.post('/api/init/preview', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ error: 'json body required' }, 400);
    try {
      return c.json(await planInit(github, initEnv, body));
    } catch (e) {
      return initError(c, e);
    }
  });
  app.post('/api/init', async (c) => {
    const limited = rateLimit(c);
    if (limited) return limited;
    const bad = requireStepUp(c);
    if (bad) return bad;
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ error: 'json body required' }, 400);
    try {
      const plan = await runInit(github, initEnv, body);
      db.audit('init', plan.repo, 'ok');
      return c.json(plan);
    } catch (e) {
      db.audit('init', String(body.repo ?? ''), 'fail');
      return initError(c, e);
    }
  });

  // ---- SPA ----
  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.map': 'application/json',
  };
  function serveIndex(c: Context) {
    const p = join(env.webDist, 'index.html');
    if (!existsSync(p)) return c.text('web build missing', 503);
    // the build uses relative asset URLs (for GitHub Pages); make them absolute for nested routes like /r/o/r
    return c.body(readFileSync(p, 'utf8').replaceAll('="./assets/', '="/assets/'), 200, {
      'Content-Type': MIME['.html'],
    });
  }
  app.get('*', (c) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/api/') || path.startsWith('/auth/'))
      return c.json({ error: 'not found' }, 404);
    const rel = normalize(decodeURIComponent(path)).replace(/^([/\\]|\.\.)+/g, '');
    const file = join(env.webDist, rel);
    if (rel && file.startsWith(env.webDist) && existsSync(file) && statSync(file).isFile())
      return c.body(readFileSync(file), 200, {
        'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'public, max-age=300',
      });
    return serveIndex(c);
  });

  app.onError((e, c) => {
    console.error(`error ${c.req.method} ${new URL(c.req.url).pathname}: ${e.message}`);
    return c.json({ error: 'internal error' }, 500);
  });
  return app;
}
