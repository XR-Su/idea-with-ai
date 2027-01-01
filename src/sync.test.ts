import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newIdea, DATA_KEY } from './data';
import { IdeaSync, readSync, readSyncBackups, recoverSyncReplacement, SYNC_BACKUPS_KEY, SYNC_KEY } from './sync';
import { ideaSnapshot } from './sync-format';
import type { SyncView } from './sync';
import type { Idea } from './types';

const TOKEN = `idea1_${'A'.repeat(43)}`;
const endpoint = 'https://sync.example.test/idea-sync';
beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function setup(remoteIdeas?: Idea[], version = 1, dirty = true) {
  let ideas = [newIdea()];
  ideas[0].input = 'Local unsent diary';
  localStorage.setItem(DATA_KEY, JSON.stringify(ideas));
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty, lastSyncedAt: '' }));
  let view: SyncView;
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ version, snapshot: ideaSnapshot(remoteIdeas || ideas) })));
  const service = new IdeaSync(localStorage, endpoint, { read: () => ideas, canWrite: () => true, canReplace: () => true,
    replace: value => { ideas = value; }, changed: value => { view = value; } }, fetcher);
  return { service, fetcher, ideas: () => ideas, view: () => view };
}
it('preserves credentials and local changes without requests while sync is paused', async () => {
  vi.useFakeTimers();
  const ideas = [newIdea()]; localStorage.setItem(DATA_KEY, JSON.stringify(ideas));
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: false, lastSyncedAt: '' }));
  const fetcher = vi.fn(); const replace = vi.fn(); let view!: SyncView;
  const service = new IdeaSync(localStorage, '', { read: () => ideas, canWrite: () => true, canReplace: () => true, replace, changed: value => { view = value; } }, fetcher);
  expect(view.status).toBe('disabled');
  ideas[0].input = 'Saved while paused'; localStorage.setItem(DATA_KEY, JSON.stringify(ideas));
  service.markDirty(); await vi.advanceTimersByTimeAsync(3000); await service.sync();
  expect(fetcher).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
  expect(readSync(localStorage)).toMatchObject({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: true });
  expect(JSON.parse(localStorage.getItem(DATA_KEY)!)[0].input).toBe('Saved while paused');
  expect(view.status).toBe('disabled'); service.dispose();
});
it('backs up local data before applying a newer cloud version when there are no local changes', async () => {
  const remote = [{ ...newIdea(), input: 'Computer cloud diary' }];
  const s = setup(remote, 2, false); await s.service.sync();
  expect(s.ideas()).toEqual(remote);
  expect(readSyncBackups(localStorage)[0].ideas[0].input).toBe('Local unsent diary');
  expect(readSync(localStorage)?.dirty).toBe(false);
  expect(s.view().status).toBe('backup');
  expect(s.fetcher).toHaveBeenCalledTimes(1);
  s.service.dispose();
});
it('binds the native fetch receiver for browsers that reject a class-instance receiver', async () => {
  const ideas = [newIdea()]; localStorage.setItem(DATA_KEY, JSON.stringify(ideas));
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: false, lastSyncedAt: '' }));
  vi.stubGlobal('fetch', function (this: unknown) {
    if (this !== globalThis) throw new TypeError('Illegal invocation');
    return Promise.resolve(new Response(JSON.stringify({ version: 1, snapshot: ideaSnapshot(ideas) })));
  });
  let view!: SyncView;
  const service = new IdeaSync(localStorage, endpoint, { read: () => ideas, canWrite: () => true, canReplace: () => true, replace: () => {}, changed: value => { view = value; } });
  await service.sync(); expect(view.status).toBe('synced'); service.dispose();
});
it('keeps local data and refuses replacement when backups cannot be saved', async () => {
  const s = setup([], 2, false);
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === SYNC_BACKUPS_KEY) throw new DOMException('Quota', 'QuotaExceededError');
    return original.call(this, key, value);
  });
  await s.service.sync();
  expect(s.ideas()[0].input).toBe('Local unsent diary');
  expect(JSON.parse(localStorage.getItem(DATA_KEY)!)[0].input).toBe('Local unsent diary');
  expect(s.view().status).toBe('error');
  s.service.dispose();
});
it('rolls back both ideas and sync state if metadata save fails after writing cloud ideas', async () => {
  const s = setup([], 2, false);
  const before = localStorage.getItem(DATA_KEY);
  const original = Storage.prototype.setItem;
  let failed = false;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === SYNC_KEY && !failed) { failed = true; throw new DOMException('Quota'); }
    return original.call(this, key, value);
  });
  await s.service.sync();
  expect(localStorage.getItem(DATA_KEY)).toBe(before);
  expect(readSync(localStorage)?.version).toBe(1);
  expect(s.ideas()).toHaveLength(1); s.service.dispose();
});
it('rejects unknown cloud format and does not wipe local data', async () => {
  const s = setup();
  s.fetcher.mockResolvedValueOnce(new Response('{"version":2,"snapshot":{"version":77,"ideas":[]}}'));
  await s.service.sync();
  expect(s.ideas()[0].input).toBe('Local unsent diary');
  expect(s.view().status).toBe('error'); s.service.dispose();
});
it('rejects unknown nested cloud fields instead of silently discarding them', async () => {
  const s = setup([], 2, false);
  const future = { ...s.ideas()[0], futureField: 'new content' };
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, snapshot: { version: 1, ideas: [future] } })));
  await s.service.sync();
  expect(s.ideas()[0].input).toBe('Local unsent diary');
  expect(s.view().status).toBe('error');
  s.service.dispose();
});
it('resolves a lost committed upload by retrying its operation before pulling', async () => {
  const s = setup(); const snapshot = ideaSnapshot(s.ideas());
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: true, lastSyncedAt: '', pending: { action: 'push', expectedVersion: 1, operationId: 'operation-1', snapshot } }));
  s.service.dispose();
  const calls: object[] = [];
  const fetcher = vi.fn(async (_url, options) => { calls.push(JSON.parse(String(options?.body))); return new Response(JSON.stringify({ version: 2, snapshot })); });
  const service = new IdeaSync(localStorage, endpoint, { read: s.ideas, canWrite: () => true, canReplace: () => true, replace: () => {}, changed: () => {} }, fetcher);
  await service.sync();
  expect(calls).toEqual([expect.objectContaining({ action: 'push', operationId: 'operation-1' }), { action: 'pull' }]);
  expect(readSync(localStorage)?.pending).toBeUndefined(); expect(readSync(localStorage)?.version).toBe(2); service.dispose();
});
it('does not replace an active edit or AI operation; retry can apply after it completes', async () => {
  let editable = false; let ideas = [newIdea()]; localStorage.setItem(DATA_KEY, JSON.stringify(ideas));
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: false, lastSyncedAt: '' }));
  const service = new IdeaSync(localStorage, endpoint, { read: () => ideas, canWrite: () => true, canReplace: () => editable, replace: next => { ideas = next; }, changed: () => {} }, vi.fn(async () => new Response('{"version":2,"snapshot":{"version":1,"ideas":[]}}')));
  await service.sync(); expect(ideas).toHaveLength(1);
  editable = true; await service.sync(); expect(ideas).toEqual([]); service.dispose();
});
it('stops a late cloud response after disposal and does not overwrite storage', async () => {
  const s = setup([], 2); let resolve!: (response: Response) => void;
  s.fetcher.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const pending = s.service.sync(); s.service.dispose();
  resolve(new Response('{"version":2,"snapshot":{"version":1,"ideas":[]}}')); await pending;
  expect(s.ideas()).toHaveLength(1);
});
it('stops a cloud replacement when another tab changes sync metadata before the storage event', async () => {
  const s = setup([], 2, false);
  let resolve!: (response: Response) => void;
  s.fetcher.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const pending = s.service.sync();
  const changed = { ...readSync(localStorage)!, version: 3 };
  localStorage.setItem(SYNC_KEY, JSON.stringify(changed));
  resolve(new Response('{"version":2,"snapshot":{"version":1,"ideas":[]}}'));
  await pending;
  expect(s.ideas()[0].input).toBe('Local unsent diary');
  expect(readSync(localStorage)?.version).toBe(3);
  expect(s.view().status).toBe('error');
  s.service.dispose();
});
it('restores original ideas on the next startup after an interrupted replacement', () => {
  const original = JSON.stringify([newIdea()]);
  localStorage.setItem(DATA_KEY, '[]');
  localStorage.setItem('idea-with-ai.sync-replacement.v1', JSON.stringify({ ideas: original, sync: null }));
  recoverSyncReplacement(localStorage);
  expect(localStorage.getItem(DATA_KEY)).toBe(original);
  expect(localStorage.getItem(SYNC_KEY)).toBeNull();
});
it('keeps new edits dirty when an earlier upload finishes', async () => {
  const s = setup(); let resolve!: (r: Response) => void;
  // pull version 1, then leave upload in flight.
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: ideaSnapshot(s.ideas()) }))).mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const pending = s.service.sync();
  await vi.waitFor(() => expect(s.fetcher).toHaveBeenCalledTimes(2));
  const uploaded = JSON.parse(String(s.fetcher.mock.calls[1][1].body)).snapshot;
  s.ideas()[0].input = 'Typed while upload was in flight'; localStorage.setItem(DATA_KEY, JSON.stringify(s.ideas())); s.service.markDirty();
  resolve(new Response(JSON.stringify({ version: 2, snapshot: uploaded }))); await pending;
  expect(readSync(localStorage)?.dirty).toBe(true);
  expect(s.ideas()[0].input).toBe('Typed while upload was in flight'); s.service.dispose();
});

it('pauses on divergent local and cloud changes until a user chooses an overwrite', async () => {
  const remote = [{ ...newIdea(), input: 'Cloud version' }];
  const s = setup(remote, 2);
  await s.service.sync();
  expect(s.view().status).toBe('conflict');
  expect(s.ideas()[0].input).toBe('Local unsent diary');
  expect(readSyncBackups(localStorage)).toEqual([]);
  await s.service.overwrite('cloud');
  expect(s.ideas()).toEqual(remote);
  expect(readSyncBackups(localStorage)[0].ideas[0].input).toBe('Local unsent diary');
  s.service.dispose();
});

it('never applies a merge plan if the user edits while the plan is in flight', async () => {
  const s = setup([], 2);
  await s.service.sync();
  let resolve!: (r: Response) => void;
  s.fetcher.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const plan = s.service.prepareMerge();
  s.ideas()[0].input = 'New edit while planning'; localStorage.setItem(DATA_KEY, JSON.stringify(s.ideas())); s.service.markDirty();
  resolve(new Response(JSON.stringify({ version: 2, baseAvailable: true, conflicts: [], snapshot: ideaSnapshot([]) })));
  await expect(plan).rejects.toThrow('本地内容已变化');
  expect(s.ideas()[0].input).toBe('New edit while planning');
  expect(s.view().status).toBe('conflict');
  s.service.dispose();
});

it('merges selected conflicts, backs up local data and uploads the result', async () => {
  const s = setup([], 2);
  await s.service.sync();
  const original = s.ideas()[0];
  const cloud = { ...original, input: 'Cloud draft' };
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, baseAvailable: true, conflicts: [{ key: `id:${original.id}`, reason: 'changed', local: original, cloud }], snapshot: null })));
  await s.service.prepareMerge();
  expect(s.view().conflict?.conflicts?.[0].reason).toBe('changed');
  const merged = ideaSnapshot([cloud]);
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, baseAvailable: true, conflicts: [], snapshot: merged })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, snapshot: ideaSnapshot([]) })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 3, snapshot: merged })));
  await s.service.prepareMerge({ [`id:${original.id}`]: 'cloud' });
  expect(s.ideas()[0].input).toBe('Cloud draft');
  expect(readSyncBackups(localStorage)[0].ideas[0].input).toBe('Local unsent diary');
  expect(readSync(localStorage)).toMatchObject({ version: 3, dirty: false });
  s.service.dispose();
});

it('restores a server history version as a new upload while backing up local content', async () => {
  const s = setup(undefined, 1, false);
  const historical = ideaSnapshot([{ ...s.ideas()[0], input: 'Historical draft' }]);
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: historical })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: ideaSnapshot(s.ideas()) })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: ideaSnapshot(s.ideas()) })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, snapshot: historical })));
  await s.service.restoreCloud(1);
  expect(s.ideas()[0].input).toBe('Historical draft');
  expect(readSyncBackups(localStorage)[0].ideas[0].input).toBe('Local unsent diary');
  expect(readSync(localStorage)).toMatchObject({ version: 2, dirty: false });
  s.service.dispose();
});
