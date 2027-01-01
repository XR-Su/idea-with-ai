import { validateIdeas } from './data';
import type { Idea } from './types';

export interface IdeaSnapshot { version: 1; ideas: Idea[] }
export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
export const TOKEN_PATTERN = /^idea1_[A-Za-z0-9_-]{43}$/;

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('同步数据包含不支持的字段，本地灵感已保留。');
  return value as Record<string, unknown>;
}
function checkMessages(value: unknown) {
  if (!Array.isArray(value)) throw new Error('同步数据格式无效，本地灵感已保留。');
  for (const m of value) fields(m, ['id', 'role', 'content', 'createdAt', 'silent', 'thinkingMode', 'collapsed']);
}
function checkDraft(value: unknown, version = false) {
  const d = fields(value, ['title', 'content', 'createdAt', 'snapshot', 'thinkingMode', ...(version ? ['id', 'number', 'updatedAt'] : [])]);
  checkMessages(d.snapshot);
}
export function ideaSnapshot(value: unknown): IdeaSnapshot {
  if (!Array.isArray(value)) throw new Error('同步数据格式无效，本地灵感已保留。');
  for (const item of value) {
    const i = fields(item, ['id', 'title', 'createdAt', 'updatedAt', 'messages', 'input', 'mode', 'thinkingMode', 'versions', 'archiveDraft']);
    checkMessages(i.messages);
    if (!Array.isArray(i.versions)) throw new Error('同步数据格式无效，本地灵感已保留。');
    for (const version of i.versions) checkDraft(version, true);
    if (i.archiveDraft !== undefined) checkDraft(i.archiveDraft);
  }
  const snapshot: IdeaSnapshot = { version: 1, ideas: validateIdeas(value) };
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > MAX_SNAPSHOT_BYTES) throw new Error('灵感超过 4 MiB，同步已暂停；请先导出备份。');
  return snapshot;
}
export function parseSnapshot(value: unknown): IdeaSnapshot {
  const snapshot = fields(value, ['version', 'ideas']);
  if (snapshot.version !== 1) throw new Error('云端灵感格式不受支持，本地灵感已保留。');
  return ideaSnapshot(snapshot.ideas);
}
