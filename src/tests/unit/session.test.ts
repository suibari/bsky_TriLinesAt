import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { hasCurrentWritePermissions, isPermissionError } from '$lib/auth/permissions';

const mocks = vi.hoisted(() => ({
  init: vi.fn(), redirect: vi.fn(), signIn: vi.fn(), signOut: vi.fn(), agent: vi.fn(function () {}),
  goto: vi.fn()
}));
vi.mock('$lib/auth/client', () => ({ createClient: async () => ({
  init: mocks.init, signInRedirect: mocks.redirect, signIn: mocks.signIn
}) }));
vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('@atproto/api', () => ({ Agent: mocks.agent }));
import { initSession, session } from '$lib/auth/session';

const current = 'atproto repo:com.suibari.trilinesat.diary repo:com.suibari.trilinesat.like';
const legacy = 'atproto repo:blue.trilinesat.diary repo:blue.trilinesat.like';

beforeEach(() => {
  vi.clearAllMocks();
  session.set({ agent: null, did: null, isAuthenticated: false, loading: true });
});

function oauthSession(scope: string) {
  return { did: 'did:plc:test', getTokenInfo: async () => ({ scope }), signOut: mocks.signOut };
}

describe('OAuth scope migration', () => {
  it('reauthorizes a restored legacy session before allowing writes', async () => {
    mocks.init.mockResolvedValue({ session: oauthSession(legacy) });
    await initSession();
    expect(mocks.redirect).toHaveBeenCalledWith('did:plc:test', { state: 'scope-upgrade' });
    expect(get(session).isAuthenticated).toBe(false);
    expect(mocks.agent).not.toHaveBeenCalled();
  });

  it('does not redirect repeatedly if the callback lacks permissions', async () => {
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    mocks.init.mockResolvedValue({ session: oauthSession(legacy), state: 'scope-upgrade' });
    await initSession();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.signOut).toHaveBeenCalled();
    expect(get(session).loading).toBe(false);
    expect(alert).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('passes the OAuth session directly to Agent for an authorized session', async () => {
    const oauth = oauthSession(current);
    mocks.init.mockResolvedValue({ session: oauth });
    await initSession();
    expect(mocks.agent).toHaveBeenCalledWith(oauth);
    expect(get(session).isAuthenticated).toBe(true);
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it.each([current, 'atproto transition:generic', 'atproto repo:*'])(
    'accepts existing sufficient grants: %s', scope => {
      expect(hasCurrentWritePermissions(scope)).toBe(true);
    }
  );

  it.each([legacy, 'atproto repo:com.suibari.trilinesat.diary',
    'atproto repo:com.suibari.trilinesat.diary repo:com.suibari.trilinesat.like?action=create'])(
    'rejects incomplete write grants: %s', scope => {
      expect(hasCurrentWritePermissions(scope)).toBe(false);
    }
  );

  it('distinguishes permission failures from network and indexing failures', () => {
    expect(isPermissionError({ status: 403 })).toBe(true);
    expect(isPermissionError({ error: 'InvalidScope' })).toBe(true);
    expect(isPermissionError({ status: 500 })).toBe(false);
    expect(isPermissionError(new Error('Network failure'))).toBe(false);
  });
});

describe('did hint auto login', () => {
  const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
  const entry = `/entry/${DID}/3abc`;

  function visit(path: string) {
    vi.stubGlobal('window', { location: { href: `https://trilinesat.suibari.com${path}` } });
  }

  afterEach(() => vi.unstubAllGlobals());

  it('starts OAuth with the hinted DID when signed out, returning to the entry page', async () => {
    visit(`${entry}?did=${encodeURIComponent(DID)}`);
    mocks.init.mockResolvedValue(undefined);
    mocks.signIn.mockResolvedValue(undefined);
    await initSession();
    expect(mocks.goto).toHaveBeenCalledWith(entry, expect.objectContaining({ replaceState: true }));
    expect(mocks.signIn).toHaveBeenCalledWith(DID, { state: entry });
  });

  it('keeps the existing session and does not start OAuth when already signed in', async () => {
    visit(`${entry}?did=${encodeURIComponent('did:plc:zzzzzzzzzzzzzzzzzzzzzzzz')}`);
    mocks.init.mockResolvedValue({ session: oauthSession(current) });
    await initSession();
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.goto).toHaveBeenCalledWith(entry, expect.objectContaining({ replaceState: true }));
    expect(get(session).did).toBe('did:plc:test');
  });

  it('strips a malformed hint without starting OAuth', async () => {
    visit('/?did=alice.bsky.social');
    mocks.init.mockResolvedValue(undefined);
    await initSession();
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.goto).toHaveBeenCalledWith('/', expect.objectContaining({ replaceState: true }));
    expect(get(session).loading).toBe(false);
  });

  it('falls back to the signed-out view if starting OAuth fails', async () => {
    visit(`${entry}?did=${encodeURIComponent(DID)}`);
    mocks.init.mockResolvedValue(undefined);
    mocks.signIn.mockRejectedValue(new Error('aborted'));
    await initSession();
    expect(get(session)).toMatchObject({ isAuthenticated: false, loading: false });
  });

  it('returns to the page stored in the OAuth state after the callback', async () => {
    visit('/');
    mocks.init.mockResolvedValue({ session: oauthSession(current), state: entry });
    await initSession();
    expect(get(session).isAuthenticated).toBe(true);
    expect(mocks.goto).toHaveBeenCalledWith(entry, { replaceState: true });
  });

  it('does not navigate for non-path states', async () => {
    visit('/');
    mocks.init.mockResolvedValue({ session: oauthSession(current), state: 'state' });
    await initSession();
    expect(mocks.goto).not.toHaveBeenCalled();
  });
});
