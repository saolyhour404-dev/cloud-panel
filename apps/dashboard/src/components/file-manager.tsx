'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Archive, ChevronRight, Code2, Download, File as FileIcon, FileArchive, FileCode2, FileImage, FileJson, FileText, Folder,
  FolderOpen, FolderPlus, MoreHorizontal, Pencil, RefreshCw, Save, Search, Shield, Trash2, Upload, UploadCloud,
} from 'lucide-react';
import { cn, formatBytes, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { FileEntry } from '@cloud-panel/types';
import { filesApi, type FileTarget } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Skeleton, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';
import { Field, Input, Textarea } from '@/components/ui/forms';
import { ConfirmDialog, EmptyState, ErrorState } from '@/components/shared';

function fileIcon(entry: FileEntry) {
  if (entry.type === 'directory') return { Icon: Folder, cls: 'text-amber-400 bg-amber-400/10 border-amber-400/20' };
  if (entry.type === 'symlink') return { Icon: FolderOpen, cls: 'text-accent bg-accent/10 border-accent/20' };
  const name = entry.name.toLowerCase();
  if (name.endsWith('.zip') || name.endsWith('.tar.gz') || name.endsWith('.tgz') || name.endsWith('.jar')) return { Icon: FileArchive, cls: 'text-orange-400 bg-orange-400/10 border-orange-400/20' };
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(name)) return { Icon: FileImage, cls: 'text-pink-400 bg-pink-400/10 border-pink-400/20' };
  if (name.endsWith('.json')) return { Icon: FileJson, cls: 'text-yellow-400 bg-yellow-400/10 border-yellow-400/20' };
  if (/\.(js|ts|tsx|jsx|php|py|go|sh|yml|yaml|toml|conf|properties|env)$/.test(name) || name.startsWith('.env')) return { Icon: FileCode2, cls: 'text-sky-400 bg-sky-400/10 border-sky-400/20' };
  if (/\.(txt|md|log|csv|ini|cfg)$/.test(name) || name === 'Dockerfile') return { Icon: FileText, cls: 'text-slate-400 bg-slate-400/10 border-slate-400/20' };
  return { Icon: FileIcon, cls: 'text-muted-foreground bg-surface-2 border-border' };
}

export function FileManager({ target, title = 'Files', className }: { target: FileTarget; title?: string; className?: string }) {
  const queryClient = useQueryClient();
  const [path, setPath] = React.useState('');
  const [filter, setFilter] = React.useState('');
  const [editorFile, setEditorFile] = React.useState<FileEntry | null>(null);
  const [editContent, setEditContent] = React.useState('');
  const [folderOpen, setFolderOpen] = React.useState(false);
  const [newFolder, setNewFolder] = React.useState('');
  const [moveTarget, setMoveTarget] = React.useState<FileEntry | null>(null);
  const [moveValue, setMoveValue] = React.useState('');
  const [chmodTarget, setChmodTarget] = React.useState<FileEntry | null>(null);
  const [chmodValue, setChmodValue] = React.useState('');
  const [deleteTarget, setDeleteTarget] = React.useState<FileEntry | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const zipInputRef = React.useRef<HTMLInputElement | null>(null);

  const targetKey = target.kind === 'project' ? `project:${target.id}` : `game:${target.id}`;
  const queryKey = ['files', targetKey, path];
  const filesQuery = useQuery({
    queryKey,
    queryFn: () => filesApi.list(target, path),
    refetchOnWindowFocus: false,
  });

  const contentQuery = useQuery({
    queryKey: ['file-content', targetKey, editorFile?.path],
    queryFn: () => filesApi.content(target, editorFile!.path),
    enabled: Boolean(editorFile),
    staleTime: 0,
    gcTime: 0,
  });

  React.useEffect(() => {
    if (contentQuery.data) setEditContent(contentQuery.data.content ?? '');
  }, [contentQuery.data]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['files', targetKey, path] });
  };
  const invalidateAll = () => void queryClient.invalidateQueries({ queryKey: ['files', targetKey] });

  const saveMutation = useMutation({
    mutationFn: () => filesApi.save(target, editorFile!.path, editContent),
    onSuccess: () => {
      toast.success('File saved', { description: editorFile?.path });
      setEditorFile(null);
      invalidateAll();
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const actionMutation = useMutation({
    mutationFn: async (action: { type: 'mkdir' | 'delete' | 'move' | 'chmod' | 'unzip'; entry?: FileEntry; value?: string; to?: string }) => {
      switch (action.type) {
        case 'mkdir': return filesApi.mkdir(target, action.value!);
        case 'delete': return filesApi.remove(target, action.entry!.path);
        case 'move': return filesApi.move(target, action.entry!.path, action.to!);
        case 'chmod': return filesApi.chmod(target, action.entry!.path, action.value!);
        case 'unzip': return filesApi.unzip(target, action.entry!.path, '');
      }
    },
    onSuccess: (_data, action) => {
      const labels: Record<string, string> = { mkdir: 'Folder created', delete: 'Deleted', move: 'Moved', chmod: 'Permissions updated', unzip: 'Archive extracted' };
      toast.success(labels[action.type]);
      setFolderOpen(false); setNewFolder(''); setMoveTarget(null); setChmodTarget(null); setDeleteTarget(null);
      invalidateAll();
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      if (/\.zip$/i.test(file.name)) {
        await filesApi.zipUpload(target, path, file);
        return 'extracted' as const;
      }
      await filesApi.upload(target, path, file);
      return 'uploaded' as const;
    },
    onSuccess: (kind, file) => {
      toast.success(kind === 'extracted' ? 'Archive extracted' : 'File uploaded', { description: file.name });
      invalidateAll();
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (zipInputRef.current) zipInputRef.current.value = '';
    },
    onError: (error) => {
      toast.error(getErrorMessage(error));
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (zipInputRef.current) zipInputRef.current.value = '';
    },
  });

  const entries = (filesQuery.data?.data ?? []).filter((e) => e.name.toLowerCase().includes(filter.toLowerCase()));
  const breadcrumbs = path ? path.split('/') : [];
  const volume = filesQuery.data?.meta?.volume;

  const openEntry = (entry: FileEntry) => {
    if (entry.type === 'directory') {
      setPath(entry.path);
      setFilter('');
    } else {
      setEditorFile(entry);
      setEditContent('');
    }
  };

  return (
    <div className={cn('overflow-hidden rounded-2xl border border-border bg-card', className)}>
      <div className="flex flex-col gap-3 border-b border-border p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-[15px] font-semibold">{title}</h3>
            {volume ? <Badge variant="secondary" className="font-mono text-[10.5px]">{volume}</Badge> : null}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1 text-[12.5px]">
            <button onClick={() => { setPath(''); setFilter(''); }} className={cn('rounded-md px-1.5 py-0.5 transition-colors hover:bg-surface-2', path === '' ? 'font-medium text-foreground' : 'text-muted-foreground')}>/</button>
            {breadcrumbs.map((part, index) => {
              const sub = breadcrumbs.slice(0, index + 1).join('/');
              return (
                <React.Fragment key={sub}>
                  <ChevronRight className="size-3 text-muted-foreground/50" />
                  <button onClick={() => { setPath(sub); setFilter(''); }} className={cn('rounded-md px-1.5 py-0.5 transition-colors hover:bg-surface-2', index === breadcrumbs.length - 1 ? 'font-medium text-foreground' : 'text-muted-foreground')}>{part}</button>
                </React.Fragment>
              );
            })}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter…" className="h-8 w-[140px] pl-8 text-xs" />
          </div>
          <Button variant="secondary" size="sm" onClick={() => { setNewFolder(''); setFolderOpen(true); }}><FolderPlus /> New folder</Button>
          <Button variant="secondary" size="sm" loading={uploadMutation.isPending} onClick={() => fileInputRef.current?.click()}><Upload /> Upload</Button>
          <Button variant="secondary" size="sm" loading={uploadMutation.isPending} onClick={() => zipInputRef.current?.click()}><FileArchive /> Upload ZIP</Button>
          <Button variant="ghost" size="icon-sm" onClick={refresh} aria-label="Refresh files"><RefreshCw className={filesQuery.isFetching ? 'animate-spin' : ''} /></Button>
          <input ref={fileInputRef} type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadMutation.mutate(f); }} />
          <input ref={zipInputRef} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadMutation.mutate(f); }} />
        </div>
      </div>

      {filesQuery.isLoading ? (
        <div className="space-y-2 p-4">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-11 w-full" />)}</div>
      ) : filesQuery.error ? (
        <div className="p-4"><ErrorState error={filesQuery.error} onRetry={() => void filesQuery.refetch()} /></div>
      ) : entries.length === 0 ? (
        <EmptyState
          className="m-4 border-0"
          icon={FolderOpen}
          title={filter ? 'No files match the filter' : path ? 'This folder is empty' : 'Your persistent volume is empty'}
          description={path ? 'Upload files, extract a ZIP archive, or create a folder to get started.' : 'Everything in /data is persistent and included in project backups. Upload files or extract an archive here.'}
          action={<><Button size="sm" variant="secondary" onClick={() => fileInputRef.current?.click()}><UploadCloud /> Upload file</Button><Button size="sm" variant="secondary" onClick={() => { setNewFolder(''); setFolderOpen(true); }}><FolderPlus /> New folder</Button></>}
        />
      ) : (
        <Table>
          <THead>
            <TR className="hover:bg-transparent">
              <TH className="pl-5">Name</TH>
              <TH>Size</TH>
              <TH>Permissions</TH>
              <TH>Modified</TH>
              <TH className="w-12 pr-5" />
            </TR>
          </THead>
          <TBody>
            {entries.map((entry) => {
              const { Icon, cls } = fileIcon(entry);
              return (
                <TR key={entry.path} className="group cursor-pointer" onDoubleClick={() => openEntry(entry)}>
                  <TD className="pl-5" onClick={() => entry.type === 'directory' && openEntry(entry)}>
                    <div className="flex items-center gap-3">
                      <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border', cls)}><Icon className="size-4" /></span>
                      <span className="truncate text-[13px] font-medium text-foreground group-hover:text-primary">{entry.name}{entry.type === 'symlink' ? <span className="ml-1 text-[10px] text-muted-foreground">symlink</span> : null}</span>
                    </div>
                  </TD>
                  <TD><span className="font-mono text-xs text-muted-foreground">{entry.type === 'directory' ? '—' : formatBytes(entry.size)}</span></TD>
                  <TD><span className="font-mono text-xs text-muted-foreground">{entry.mode}</span></TD>
                  <TD><span className="whitespace-nowrap text-xs text-muted-foreground">{entry.modified_at ? relativeTime(entry.modified_at) : '—'}</span></TD>
                  <TD className="pr-5 text-right" onClick={(e) => e.stopPropagation()}>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${entry.name}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {entry.type === 'directory' ? (
                          <DropdownMenuItem onSelect={() => openEntry(entry)}><FolderOpen /> Open folder</DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem onSelect={() => openEntry(entry)}><Pencil /> Open / edit</DropdownMenuItem>
                        )}
                        <DropdownMenuItem onSelect={() => window.open(filesApi.downloadUrl(target, entry.path), '_blank')}><Download /> Download as ZIP</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => { setMoveTarget(entry); setMoveValue(entry.path); }}><Code2 /> Rename or move</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => { setChmodTarget(entry); setChmodValue(entry.mode); }}><Shield /> Permissions</DropdownMenuItem>
                        {entry.type === 'file' && /\.zip$/i.test(entry.name) ? <DropdownMenuItem disabled={actionMutation.isPending} onSelect={() => actionMutation.mutate({ type: 'unzip', entry })}><Archive /> Extract here</DropdownMenuItem> : null}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem destructive onSelect={() => setDeleteTarget(entry)}><Trash2 /> Delete</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
      <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-[11.5px] text-muted-foreground">
        <span>{entries.length} item{entries.length === 1 ? '' : 's'} · double-click a folder to open</span>
        <span>{uploadMutation.isPending ? 'Uploading…' : 'All paths are confined to this volume'}</span>
      </div>

      {/* Editor */}
      <Dialog open={Boolean(editorFile)} onOpenChange={(open) => { if (!open) setEditorFile(null); }}>
        <DialogContent size="xl" className="h-[86vh]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 pr-4"><FileCode2 className="size-4 text-primary" /><span className="truncate font-mono text-base">{editorFile?.name}</span></DialogTitle>
            <DialogDescription className="truncate font-mono text-xs">{editorFile?.path} · {editorFile ? formatBytes(editorFile.size) : ''}</DialogDescription>
          </DialogHeader>
          {contentQuery.isLoading ? (
            <div className="flex-1 space-y-3 p-6"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-5 w-full" /><Skeleton className="h-64 w-full" /></div>
          ) : contentQuery.error ? (
            <DialogBody><ErrorState error={contentQuery.error} onRetry={() => void contentQuery.refetch()} /></DialogBody>
          ) : contentQuery.data && !contentQuery.data.editable ? (
            <DialogBody className="flex flex-col items-center justify-center text-center">
              <FileIcon className="size-10 text-muted-foreground" />
              <p className="mt-3 text-sm font-medium">This file can&apos;t be edited as text</p>
              <p className="mt-1 text-xs text-muted-foreground">It may be binary, too large, or not valid UTF-8. Download it to inspect locally.</p>
            </DialogBody>
          ) : (
            <DialogBody className="flex min-h-0 flex-1 flex-col gap-2 bg-[#07080d] p-0">
              <textarea
                spellCheck={false}
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                className="min-h-0 flex-1 resize-none bg-transparent p-5 font-mono text-[13px] leading-relaxed text-slate-200 outline-none"
                placeholder="Empty file"
              />
            </DialogBody>
          )}
          <DialogFooter>
            <span className="mr-auto hidden text-[11.5px] text-muted-foreground sm:block">Files are saved directly to the persistent volume.</span>
            <Button variant="ghost" onClick={() => setEditorFile(null)}>Cancel</Button>
            <Button loading={saveMutation.isPending} disabled={!contentQuery.data?.editable} onClick={() => saveMutation.mutate()}><Save /> Save file</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* New folder */}
      <ConfirmDialog open={folderOpen} onOpenChange={setFolderOpen} title="Create folder" description={`A new folder inside /${path || ''}.`} confirmLabel="Create folder" destructive={false} loading={actionMutation.isPending} confirmDisabled={!newFolder.trim()} onConfirm={() => actionMutation.mutate({ type: 'mkdir', value: path ? `${path}/${newFolder.trim()}` : newFolder.trim() })}>
        <Field label="Folder name" htmlFor="new-folder"><Input id="new-folder" autoFocus value={newFolder} onChange={(e) => setNewFolder(e.target.value)} placeholder="uploads" /></Field>
      </ConfirmDialog>

      {/* Move */}
      <ConfirmDialog open={Boolean(moveTarget)} onOpenChange={(open) => !open && setMoveTarget(null)} title="Rename or move" description="Enter the new full path inside the volume." confirmLabel="Move" destructive={false} loading={actionMutation.isPending} confirmDisabled={!moveValue.trim() || moveValue === moveTarget?.path} onConfirm={() => actionMutation.mutate({ type: 'move', entry: moveTarget!, to: moveValue.trim() })}>
        <Field label="Destination path" htmlFor="move-path"><Input id="move-path" className="font-mono text-[12.5px]" value={moveValue} onChange={(e) => setMoveValue(e.target.value)} /></Field>
      </ConfirmDialog>

      {/* chmod */}
      <ConfirmDialog open={Boolean(chmodTarget)} onOpenChange={(open) => !open && setChmodTarget(null)} title="Change permissions" description="Use an octal mode such as 644, 755 or 0600." confirmLabel="Update permissions" destructive={false} loading={actionMutation.isPending} confirmDisabled={!/^[0-7]{3,4}$/.test(chmodValue)} onConfirm={() => actionMutation.mutate({ type: 'chmod', entry: chmodTarget!, value: chmodValue })}>
        <Field label="Octal mode" htmlFor="chmod-mode"><Input id="chmod-mode" className="font-mono" value={chmodValue} onChange={(e) => setChmodValue(e.target.value.replace(/[^0-7]/g, '').slice(0, 4))} placeholder="0644" /></Field>
      </ConfirmDialog>

      {/* Delete */}
      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)} title={`Delete ${deleteTarget?.type === 'directory' ? 'folder' : 'file'}?`} description={<><span className="font-mono text-foreground">{deleteTarget?.path}</span> will be permanently removed from the persistent volume.</>} confirmLabel="Delete permanently" loading={actionMutation.isPending} onConfirm={() => deleteTarget && actionMutation.mutate({ type: 'delete', entry: deleteTarget })} />
    </div>
  );
}
