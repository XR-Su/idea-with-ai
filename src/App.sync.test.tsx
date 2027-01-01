import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App';
import { archive, DATA_KEY, defaultSettings, newIdea, saveSettings, userMessage } from './data';
import { SYNC_KEY, readSync, readSyncBackups } from './sync';
import { TOKEN_PATTERN } from './sync-format';
import type { Idea } from './types';

vi.mock('./sync-config', () => ({ SYNC_ENDPOINT: 'https://sync.example.test/idea-sync' }));
const token = `idea1_${'A'.repeat(43)}`;
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function(this: HTMLDialogElement) { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function(this: HTMLDialogElement) { this.removeAttribute('open'); } });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function connected(idea: Idea, dirty = true) {
  localStorage.setItem(DATA_KEY, JSON.stringify([idea]));
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token, backend: 'x-data-center', version: 1, dirty, lastSyncedAt: '' }));
}
async function openSync() {
  fireEvent.click(screen.getByRole('button', { name: '云端同步' }));
  await screen.findByRole('region', { name: '云端同步设置' });
}

it('creates a sharing credential and uploads ideas without settings or AI keys', async () => {
  const i = newIdea('待同步灵感'); i.messages = [userMessage('私有讨论')];
  localStorage.setItem(DATA_KEY, JSON.stringify([i]));
  saveSettings({ ...structuredClone(defaultSettings), rememberKeys: true, keys: { deepseek: 'private-api-key', minimax: '' } });
  const fetcher = vi.fn(async (_url, options) => {
    const body = JSON.parse(String(options.body));
    return new Response(JSON.stringify({ version: 1, snapshot: body.snapshot || { version: 1, ideas: [i] } }));
  });
  vi.stubGlobal('fetch', fetcher);
  render(<App />); await openSync();
  fireEvent.click(screen.getByRole('button', { name: '创建同步空间' }));
  await screen.findByRole('button', { name: '查看口令与二维码' });
  await waitFor(() => expect(readSync(localStorage)?.version).toBe(1));
  expect(TOKEN_PATTERN.test(readSync(localStorage)!.token)).toBe(true);
  const first = fetcher.mock.calls[0][1];
  expect(first.headers.Authorization).toBe(`Bearer ${readSync(localStorage)!.token}`);
  expect(JSON.parse(first.body).snapshot.ideas[0].messages[0].content).toBe('私有讨论');
  expect(first.body).not.toContain('private-api-key');
  fireEvent.click(screen.getByRole('button', { name: '查看口令与二维码' }));
  expect((screen.getByLabelText('系统生成的固定同步口令') as HTMLTextAreaElement).readOnly).toBe(true);
});

it('shows conflicting versions and backs up local data before applying the selected merge', async () => {
  const local = newIdea('本地灵感'); local.input = '本地草稿'; connected(local);
  const cloud = { ...local, input: '云端草稿' };
  let plans = 0;
  const fetcher = vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    if (body.action === 'pull') return new Response(JSON.stringify({ version: 2, snapshot: { version: 1, ideas: [cloud] } }));
    if (body.action === 'plan') return new Response(JSON.stringify(++plans === 1
      ? { version: 2, baseAvailable: true, conflicts: [{ key: `id:${local.id}`, reason: 'changed', local, cloud }], snapshot: null }
      : { version: 2, baseAvailable: true, conflicts: [], snapshot: { version: 1, ideas: [cloud] } }));
    if (body.action === 'push') return new Response(JSON.stringify({ version: 3, snapshot: body.snapshot }));
    throw new Error('unexpected action');
  });
  vi.stubGlobal('fetch', fetcher);
  render(<App />); await openSync();
  await within(screen.getByRole('region', { name: '云端同步设置' })).findByText('本地与云端有不同内容，请选择合并或覆盖');
  expect(localStorage.getItem(DATA_KEY)).toContain('本地草稿');
  fireEvent.click(screen.getByRole('button', { name: '合并灵感' }));
  await screen.findByText('同一条灵感有不同修改');
  fireEvent.click(screen.getByRole('radio', { name: /云端：/ }));
  fireEvent.click(screen.getByRole('button', { name: '确认合并' }));
  await waitFor(() => expect(localStorage.getItem(DATA_KEY)).toContain('云端草稿'));
  await waitFor(() => expect(readSync(localStorage)?.version).toBe(3));
  expect(readSyncBackups(localStorage)[0].ideas[0].input).toBe('本地草稿');
});

it('does not overwrite an unsaved plan edit; downloads and backs up after the editor closes', async () => {
  const i = newIdea('编辑中的灵感'); i.messages = [userMessage('讨论')];
  const original = archive(i, { title: '旧方案', content: '旧正文', createdAt: i.createdAt, snapshot: i.messages });
  connected(original, false);
  const cloud = { ...original, title: '云端新标题' };
  let resolve!: (response: Response) => void;
  const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }))
    .mockImplementation(async () => new Response(JSON.stringify({ version: 2, snapshot: { version: 1, ideas: [cloud] } })));
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  fireEvent.click(within(screen.getByRole('navigation', { name: '会话列表' })).getByRole('button', { name: /编辑中的灵感/ }));
  fireEvent.click(screen.getByRole('button', { name: /方案版本/ }));
  fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
  await act(async () => { resolve(new Response(JSON.stringify({ version: 2, snapshot: { version: 1, ideas: [cloud] } }))); });
  expect(localStorage.getItem(DATA_KEY)).toContain('编辑中的灵感');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(localStorage.getItem(DATA_KEY)).toContain('云端新标题'));
  expect(readSyncBackups(localStorage)[0].ideas[0].title).toBe('编辑中的灵感');
});

it('marks local changes dirty before saving so an interrupted upload cannot hide an edit', async () => {
  const i = newIdea('并发灵感'); connected(i, false);
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  render(<App />);
  fireEvent.click(within(screen.getByRole('navigation', { name: '会话列表' })).getByRole('button', { name: /并发灵感/ }));
  fireEvent.change(screen.getByRole('textbox', { name: '会话输入' }), { target: { value: '离线输入' } });
  expect(readSync(localStorage)?.dirty).toBe(true);
  expect(JSON.parse(localStorage.getItem(DATA_KEY)!)[0].input).toBe('离线输入');
});
