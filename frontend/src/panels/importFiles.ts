import { MAX_IMAGE_BYTES } from '../api/client';
import type { CreateSourceImportItem, SourceImportItem, Tier } from '../api/types';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';

export interface PickedFile { file: File; path: string }
export interface PlanItem {
  id: string; files: PickedFile[]; kind: CreateSourceImportItem['kind'] | null; issue: string;
  title: string; notes?: string; tier?: Tier | null; speaker?: string; review?: boolean;
  date?: string | null;
}
export const fileAccept = '.txt,.md,.markdown,.pdf,.docx,.png,.jpg,.jpeg,.webp';
export const fromPicker = (files: File[]) => files.map(file => ({ file, path: file.webkitRelativePath || file.name }));
export const isSystemFile = (path: string) =>
  path.split('/').some(part => (part.startsWith('.') && part !== '.' && part !== '..') || /^(Thumbs\.db|desktop\.ini)$/i.test(part));

async function walk(entry: FileSystemEntry, prefix: string): Promise<PickedFile[]> {
  const path = prefix + entry.name;
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    return [{ file, path }];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const result: PickedFile[] = [];
  while (true) {
    const page = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!page.length) return result;
    for (const child of page) result.push(...await walk(child, path + '/'));
  }
}

export async function readDrop(data: DataTransfer): Promise<PickedFile[]> {
  // DataTransfer is protected once the drop handler returns. Capture every root synchronously.
  const jobs = Array.from(data.items ?? []).filter(i => i.kind === 'file').map(i => {
    const entry = i.webkitGetAsEntry?.();
    if (entry) return walk(entry, '');
    const file = i.getAsFile();
    return file ? fromPicker([file]) : [];
  });
  return jobs.length ? (await Promise.all(jobs)).flat() : fromPicker(Array.from(data.files));
}

export function inspectFile(input: PickedFile) {
  const { file, path } = input;
  const ext = file.name.split('.').pop()?.toLowerCase();
  const kind = /\.(png|jpe?g|webp)$/i.test(file.name) ? 'image'
    : /\.(txt|md|markdown|pdf|docx)$/i.test(file.name) ? 'document' : null;
  let issue = '';
  if (Array.from(path).length > 1024 || /[\\\u0000-\u001f\u007f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') || /^[A-Za-z]:/.test(path)) issue = intake.pathError;
  else if (!kind) issue = /\.doc$/i.test(file.name) ? intake.errors.legacy_doc_unsupported : intake.unsupported;
  else if (!file.size) issue = intake.empty;
  else if (file.type.startsWith('image/') && (kind !== 'image' || file.type !== 'image/' + (ext === 'jpg' ? 'jpeg' : ext))) issue = intake.invalidType;
  else if (kind === 'image' && file.size > MAX_IMAGE_BYTES) issue = intake.imageSize;
  else if (kind === 'document' && file.size > 20 * 1024 * 1024) issue = objectBrowser.imports.documentSize;
  return { kind, issue } as const;
}

export function planFile(input: PickedFile): PlanItem {
  return { id: crypto.randomUUID(), files: [input], title: input.file.name.replace(/\.[^.]+$/, '') || input.file.name, ...inspectFile(input) };
}

export const needsFiles = (item: SourceImportItem) =>
  item.status === 'awaiting_upload' || (item.status === 'failed' && item.error !== 'source_canceled' && !item.source_id && !item.draft_id);

export function matchingFiles(item: SourceImportItem, local: Map<string, PickedFile>): File[] {
  const files: File[] = [];
  for (const path of item.paths) {
    const picked = local.get(path);
    if (!picked) return [];
    const { kind, issue } = inspectFile(picked);
    if (issue || kind !== item.kind) return [];
    files.push(picked.file);
  }
  return files;
}
