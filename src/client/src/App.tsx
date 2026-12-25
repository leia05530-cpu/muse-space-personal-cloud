import { useMemo, useRef, useState, type DragEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 } from "@hatch/space-sdk/client";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import {
  Archive, ArrowLeft, Check, ChevronRight, Clock, CloudUpload, Copy, Download,
  File, FileAudio, FileImage, FileSpreadsheet, FileText, FileVideo, Folder,
  FolderPlus, Grid2x2, KeyRound, LayoutList, Link2, Pencil, RotateCcw, Search,
  Share2, Star, Trash2, X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
type DriveFile = State["files"][number];
type FolderT = State["folders"][number];
type Share = State["shares"][number];
type Tab = "files" | "starred" | "trash" | "shares";

const MAX_BYTES = 12 * 1024 * 1024;

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
function fmtDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function remainText(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "已过期";
  const h = Math.floor(ms / 3600000);
  if (h >= 24) return `还剩 ${Math.floor(h / 24)} 天 ${h % 24} 小时`;
  if (h >= 1) return `还剩 ${h} 小时 ${Math.floor((ms % 3600000) / 60000)} 分钟`;
  return `还剩 ${Math.max(1, Math.floor(ms / 60000))} 分钟`;
}
type Kind = "image" | "video" | "audio" | "pdf" | "doc" | "sheet" | "archive" | "text" | "other";
function kindOf(f: { mime: string; name: string }): Kind {
  const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
  if (f.mime.startsWith("image/")) return "image";
  if (f.mime.startsWith("video/")) return "video";
  if (f.mime.startsWith("audio/")) return "audio";
  if (f.mime === "application/pdf" || ext === "pdf") return "pdf";
  if (["xls", "xlsx", "csv"].includes(ext) || f.mime.includes("spreadsheet")) return "sheet";
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext) || f.mime.includes("zip")) return "archive";
  if (f.mime.startsWith("text/") || ["md", "json", "log"].includes(ext)) return "text";
  if (["doc", "docx", "ppt", "pptx", "odt"].includes(ext) || f.mime.includes("document") || f.mime.includes("presentation")) return "doc";
  return "other";
}
const KIND_META: Record<Kind, { label: string; color: string }> = {
  image: { label: "图片", color: "#db2777" }, video: { label: "视频", color: "#7c3aed" },
  audio: { label: "音频", color: "#ea580c" }, pdf: { label: "PDF", color: "#dc2626" },
  doc: { label: "文档", color: "#2563eb" }, sheet: { label: "表格", color: "#059669" },
  archive: { label: "压缩包", color: "#b45309" }, text: { label: "文本", color: "#0891b2" },
  other: { label: "其他", color: "#64748b" },
};
function KindIcon({ kind, size = 30 }: { kind: Kind; size?: number }) {
  const color = KIND_META[kind].color;
  const p = { size, color, strokeWidth: 1.6 };
  switch (kind) {
    case "image": return <FileImage {...p} />;
    case "video": return <FileVideo {...p} />;
    case "audio": return <FileAudio {...p} />;
    case "sheet": return <FileSpreadsheet {...p} />;
    case "archive": return <Archive {...p} />;
    case "pdf": case "doc": case "text": return <FileText {...p} />;
    default: return <File {...p} />;
  }
}
async function readFileBase64(file: File): Promise<string> {
  const r = await fileToBase64(file);
  return r.dataBase64;
}

export function App() {
  const qc = useQueryClient();
  const state = useQuery({ queryKey: ["drive"], queryFn: () => api.getState({}) });
  const invalidate = () => qc.invalidateQueries({ queryKey: ["drive"] });
  const [tab, setTab] = useState<Tab>("files");
  const [folderId, setFolderId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | Kind>("all");
  const [sort, setSort] = useState<"recent" | "name" | "size">("recent");
  const [view, setView] = useState<"grid" | "list">("grid");
  const [dedupMode, setDedupMode] = useState<"keep" | "skip">("keep");
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // modals
  const [preview, setPreview] = useState<{ file: DriveFile; url: string; text?: string } | null>(null);
  const [shareFor, setShareFor] = useState<DriveFile | null>(null);
  const [shareHours, setShareHours] = useState(24);
  const [sharePw, setSharePw] = useState("");
  const [createdShare, setCreatedShare] = useState<Share | null>(null);
  const [promptState, setPromptState] = useState<{ title: string; value: string; onOk: (v: string) => void } | null>(null);
  const [confirmState, setConfirmState] = useState<{ text: string; onOk: () => void } | null>(null);
  const [moveFor, setMoveFor] = useState<DriveFile | null>(null);
  const [accessCode, setAccessCode] = useState("");
  const [accessPw, setAccessPw] = useState("");
  const [accessResult, setAccessResult] = useState<{ name: string; size: number; url: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState("");

  const mut = <T,>(fn: (a: T) => Promise<unknown>, okMsg?: string) => ({
    mutationFn: fn,
    onSuccess: () => { invalidate(); if (okMsg) setNotice(okMsg); },
    onError: (e: unknown) => setNotice(e instanceof Error ? e.message : "操作失败，请重试"),
  });
  const createFolder = useMutation(mut((a: { name: string; parentId: number | null }) => api.createFolder(a), "文件夹已创建"));
  const renameFolder = useMutation(mut((a: { id: number; name: string }) => api.renameFolder(a), "已重命名"));
  const deleteFolder = useMutation(mut((a: { id: number }) => api.deleteFolder(a), "文件夹已删除，内容已上移"));
  const renameFile = useMutation(mut((a: { id: number; name: string }) => api.renameFile(a), "已重命名"));
  const moveFile = useMutation(mut((a: { id: number; folderId: number | null }) => api.moveFile(a), "已移动"));
  const toggleStar = useMutation(mut((a: { id: number }) => api.toggleStar(a)));
  const trashFile = useMutation(mut((a: { id: number }) => api.trashFile(a), "已移入回收站，30 天内可恢复"));
  const restoreFile = useMutation(mut((a: { id: number }) => api.restoreFile(a), "已恢复"));
  const deleteForever = useMutation(mut((a: { id: number }) => api.deleteFileForever(a), "已彻底删除"));
  const emptyTrash = useMutation(mut((a: Record<string, never>) => api.emptyTrash(a), "回收站已清空"));
  const revokeShare = useMutation(mut((a: { id: number }) => api.revokeShare(a), "分享已撤销"));
  const createShare = useMutation({
    mutationFn: (a: { fileId: number; hours: number; password?: string }) => api.createShare(a),
    onSuccess: (r) => { invalidate(); setCreatedShare(r.share); },
    onError: (e: unknown) => setNotice(e instanceof Error ? e.message : "创建分享失败"),
  });
  const accessShare = useMutation({
    mutationFn: (a: { code: string; password?: string }) => api.accessShare(a),
    onSuccess: (r) => { invalidate(); setAccessResult(r); setNotice(""); },
    onError: (e: unknown) => { setAccessResult(null); setNotice(e instanceof Error ? e.message : "提取失败"); },
  });

  const data = state.data;
  const folders = data?.folders ?? [];
  const files = data?.files ?? [];
  const shares = data?.shares ?? [];
  const stats = data?.stats;

  const folderPath = useMemo(() => {
    const path: FolderT[] = [];
    let cur = folders.find((f) => f.id === folderId);
    while (cur) { path.unshift(cur); cur = folders.find((f) => f.id === cur?.parentId); }
    return path;
  }, [folders, folderId]);

  const visibleFolders = folders.filter((f) => f.parentId === folderId);
  const visibleFiles = useMemo(() => {
    let list = files.filter((f) => !f.trashedAt);
    if (tab === "files") list = list.filter((f) => f.folderId === folderId);
    if (tab === "starred") list = list.filter((f) => f.starred);
    if (tab === "trash") list = files.filter((f) => f.trashedAt);
    if (query.trim()) list = list.filter((f) => f.name.toLowerCase().includes(query.trim().toLowerCase()));
    if (kindFilter !== "all") list = list.filter((f) => kindOf(f) === kindFilter);
    const sorted = [...list];
    if (sort === "name") sorted.sort((a, b) => a.name.localeCompare(b.name, "zh"));
    else if (sort === "size") sorted.sort((a, b) => b.size - a.size);
    else sorted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return sorted;
  }, [files, tab, folderId, query, kindFilter, sort]);

  const searching = query.trim().length > 0 || kindFilter !== "all";
  const searchAllFiles = useMemo(() => {
    if (!searching || tab !== "files") return visibleFiles;
    let list = files.filter((f) => !f.trashedAt);
    if (query.trim()) list = list.filter((f) => f.name.toLowerCase().includes(query.trim().toLowerCase()));
    if (kindFilter !== "all") list = list.filter((f) => kindOf(f) === kindFilter);
    return list;
  }, [searching, tab, files, query, kindFilter, visibleFiles]);

  async function handleUpload(list: FileList | File[]) {
    const arr = Array.from(list);
    if (!arr.length) return;
    const results: string[] = [];
    for (const file of arr) {
      if (file.size > MAX_BYTES) { results.push(`「${file.name}」超过 12MB，已跳过`); continue; }
      if (file.size === 0) { results.push(`「${file.name}」是空文件，已跳过`); continue; }
      setUploading((u) => [...u, file.name]);
      try {
        const dataBase64 = await readFileBase64(file);
        const r = await api.uploadFile({
          name: file.name, mime: file.type || "application/octet-stream",
          folderId, dataBase64, mode: dedupMode,
        });
        if (r.status === "stored") results.push(`「${file.name}」已上传（${fmtSize(file.size)}）`);
        else if (r.status === "deduped") results.push(`「${file.name}」与「${r.duplicateOf}」内容相同，已去重，省下 ${fmtSize(r.savedBytes)}`);
        else results.push(`「${file.name}」与「${r.duplicateOf}」重复，已跳过`);
      } catch (e) {
        results.push(`「${file.name}」上传失败：${e instanceof Error ? e.message : "请重试"}`);
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
      }
    }
    invalidate();
    setNotice(results.join("；"));
  }

  async function openPreview(file: DriveFile) {
    try {
      const r = await api.getFileUrl({ id: file.id });
      let text: string | undefined;
      if (kindOf(file) === "text" && file.size < 512 * 1024) {
        text = await (await fetch(r.url)).text().catch(() => undefined);
      }
      setPreview({ file, url: r.url, text });
    } catch (e) { setNotice(e instanceof Error ? e.message : "打开预览失败"); }
  }
  async function download(file: DriveFile) {
    try {
      const r = await api.getFileUrl({ id: file.id });
      const a = document.createElement("a");
      a.href = r.url; a.download = file.name; a.target = "_blank"; a.rel = "noreferrer";
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { setNotice(e instanceof Error ? e.message : "下载失败"); }
  }
  async function copyText(text: string, label: string) {
    try { await navigator.clipboard.writeText(text); setCopied(label); setTimeout(() => setCopied(""), 2000); }
    catch { setNotice(`复制失败，请手动复制：${text}`); }
  }

  const quota = 1024 ** 3; // 1GB 参考刻度
  const usedPct = stats ? Math.min(100, (stats.physicalBytes / quota) * 100) : 0;
  const ring = 2 * Math.PI * 30;

  const btn = "inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors";
  const iconBtn = "inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--surface2)] hover:text-[var(--text)]";
  const inputCls = "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]";

  // 非主人（凭分享码提取的访客）只能看到提取入口，看不到云盘内容。
  if (data && !data.isOwner) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto max-w-lg px-4 pb-16 pt-10">
          <section className="rounded-2xl bg-[var(--surface)] p-5 shadow-sm">
            <h1 className="flex items-center gap-2 text-lg font-bold"><KeyRound size={20} className="text-[var(--accent)]" />凭分享码提取文件</h1>
            <p className="mt-1 text-sm text-[var(--dim)]">输入对方给你的分享码（和提取密码），即可下载文件。分享过期后将无法提取。</p>
            {notice && <p role="status" className="mt-3 rounded-xl bg-[var(--surface2)] px-4 py-3 text-sm">{notice}</p>}
            <div className="mt-4 space-y-2">
              <input {...FIELDS.accessShare.code} aria-label="分享码" placeholder="分享码（8位）" value={accessCode}
                onChange={(e) => setAccessCode(e.target.value.toUpperCase())}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 font-mono text-sm tracking-widest outline-none focus:border-[var(--accent)]" />
              <input {...FIELDS.accessShare.password} aria-label="提取密码" placeholder="提取密码（没有可空）" value={accessPw}
                onChange={(e) => setAccessPw(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]" />
              <button type="button" disabled={!accessCode.trim() || accessShare.isPending}
                className={`${btn} w-full justify-center bg-[var(--accent)] text-[var(--on-accent)] disabled:opacity-50`}
                onClick={() => accessShare.mutate({ code: accessCode.trim(), password: accessPw || undefined })}>
                {accessShare.isPending ? "提取中…" : "提取文件"}
              </button>
            </div>
            {accessResult && (
              <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-[var(--surface2)] px-4 py-3">
                <FileText size={22} className="text-[var(--accent)]" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">{accessResult.name}</p>
                  <p className="text-xs tabular-nums text-[var(--dim)]">{fmtSize(accessResult.size)} · 分享{remainText(accessResult.expiresAt)}</p>
                </div>
                <a href={accessResult.url} download={accessResult.name} target="_blank" rel="noreferrer"
                  className={`${btn} bg-[var(--accent)] text-[var(--on-accent)]`}><Download size={16} />下载</a>
              </div>
            )}
          </section>
        </main>
      </div>
    );
  }

  function fileActions(f: DriveFile) {
    if (tab === "trash") {
      const daysLeft = f.trashedAt ? Math.min(30, Math.max(0, Math.ceil((new Date(f.trashedAt).getTime() + 30 * 86400000 - Date.now()) / 86400000))) : 30;
      return (
        <div className="flex items-center gap-1">
          <span className="mr-1 text-xs text-[var(--amber)]">{daysLeft} 天后清除</span>
          <button type="button" aria-label={`恢复 ${f.name}`} className={iconBtn} onClick={() => restoreFile.mutate({ id: f.id })}><RotateCcw size={17} /></button>
          <button type="button" aria-label={`彻底删除 ${f.name}`} className={iconBtn}
            onClick={() => setConfirmState({ text: `彻底删除「${f.name}」？此操作不可恢复。`, onOk: () => deleteForever.mutate({ id: f.id }) })}>
            <Trash2 size={17} /></button>
        </div>
      );
    }
    return (
      <div className="flex items-center gap-0.5">
        <button type="button" aria-label={`下载 ${f.name}`} className={iconBtn} onClick={() => download(f)}><Download size={17} /></button>
        <button type="button" aria-label={`分享 ${f.name}`} className={iconBtn}
          onClick={() => { setShareFor(f); setCreatedShare(null); setSharePw(""); setShareHours(24); }}><Share2 size={17} /></button>
        <button type="button" aria-label={`${f.starred ? "取消收藏" : "收藏"} ${f.name}`} className={iconBtn} onClick={() => toggleStar.mutate({ id: f.id })}>
          <Star size={17} fill={f.starred ? "#f59e0b" : "none"} color={f.starred ? "#f59e0b" : undefined} /></button>
        <button type="button" aria-label={`重命名 ${f.name}`} className={iconBtn}
          onClick={() => setPromptState({ title: "重命名文件", value: f.name, onOk: (v) => renameFile.mutate({ id: f.id, name: v }) })}><Pencil size={16} /></button>
        <button type="button" aria-label={`移动 ${f.name}`} className={iconBtn} onClick={() => setMoveFor(f)}><Folder size={17} /></button>
        <button type="button" aria-label={`删除 ${f.name}`} className={iconBtn} onClick={() => trashFile.mutate({ id: f.id })}><Trash2 size={17} /></button>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto max-w-5xl px-4 pb-16">
        {/* 存储概览 */}
        <section className="mt-4 flex items-center gap-4 rounded-2xl bg-[var(--surface)] p-4 shadow-sm sm:gap-6 sm:p-5">
          <div className="relative h-[76px] w-[76px] shrink-0">
            <svg viewBox="0 0 76 76" className="h-full w-full -rotate-90">
              <circle cx="38" cy="38" r="30" fill="none" stroke="var(--surface2)" strokeWidth="8" />
              <circle cx="38" cy="38" r="30" fill="none" stroke="var(--accent)" strokeWidth="8" strokeLinecap="round"
                strokeDasharray={ring} strokeDashoffset={ring * (1 - Math.max(usedPct, stats && stats.physicalBytes > 0 ? 1.5 : 0) / 100)} />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-sm font-bold tabular-nums">{stats ? fmtSize(stats.physicalBytes) : "—"}</span>
              <span className="text-[10px] text-[var(--dim)]">实际占用</span>
            </div>
          </div>
          <div className="grid flex-1 grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
            <div><p className="text-lg font-bold tabular-nums">{stats?.fileCount ?? "—"}</p><p className="text-xs text-[var(--dim)]">文件</p></div>
            <div><p className="text-lg font-bold tabular-nums">{stats?.folderCount ?? "—"}</p><p className="text-xs text-[var(--dim)]">文件夹</p></div>
            <div><p className="text-lg font-bold tabular-nums text-[var(--green)]">{stats ? fmtSize(stats.savedBytes) : "—"}</p><p className="text-xs text-[var(--dim)]">去重省下</p></div>
            <div><p className="text-lg font-bold tabular-nums text-[var(--amber)]">{stats?.activeShares ?? "—"}</p><p className="text-xs text-[var(--dim)]">生效中分享</p></div>
          </div>
        </section>

        {/* 上传区 */}
        <section
          aria-label="上传文件"
          onDragOver={(e: DragEvent) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e: DragEvent) => { e.preventDefault(); setDragging(false); handleUpload(e.dataTransfer.files); }}
          className={`mt-4 rounded-2xl border-2 border-dashed p-5 text-center transition-colors ${dragging ? "border-[var(--accent)] bg-[var(--surface2)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
        >
          <CloudUpload size={34} className="mx-auto text-[var(--accent)]" />
          <p className="mt-2 text-sm font-medium">拖拽文件到这里，或</p>
          <button type="button" className={`${btn} mt-2 bg-[var(--accent)] text-[var(--on-accent)]`} onClick={() => fileInput.current?.click()}>
            选择文件上传
          </button>
          <input ref={fileInput} type="file" multiple aria-label="选择要上传的文件" className="hidden"
            onChange={(e) => { if (e.target.files) handleUpload(e.target.files); e.target.value = ""; }} />
          <p className="mt-2 text-xs text-[var(--dim)]">单文件上限 12MB · 上传到{folderPath.length ? `「${folderPath[folderPath.length - 1]?.name}」` : "根目录"} · 相同内容自动去重只存一份</p>
          <div className="mt-3 flex items-center justify-center gap-2 text-xs">
            <span className="text-[var(--dim)]">遇到重复文件：</span>
            {([["keep", "保留副本（不占空间）"], ["skip", "直接跳过"]] as const).map(([v, label]) => (
              <button key={v} type="button" aria-pressed={dedupMode === v} onClick={() => setDedupMode(v)}
                className={`rounded-full px-3 py-1.5 font-medium ${dedupMode === v ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)] text-[var(--dim)]"}`}>{label}</button>
            ))}
          </div>
          {uploading.length > 0 && <p role="status" className="mt-3 text-sm text-[var(--accent)]">正在上传：{uploading.join("、")}…</p>}
        </section>

        {notice && (
          <p role="status" className="mt-3 flex items-start justify-between gap-3 rounded-xl bg-[var(--surface2)] px-4 py-3 text-sm">
            <span>{notice}</span>
            <button type="button" aria-label="关闭提示" className="shrink-0 text-[var(--dim)]" onClick={() => setNotice("")}><X size={16} /></button>
          </p>
        )}

        {/* 页签 */}
        <nav aria-label="云盘分区" className="mt-5 flex gap-1 overflow-x-auto">
          {([["files", "全部文件"], ["starred", "收藏"], ["shares", `分享${stats?.activeShares ? ` (${stats.activeShares})` : ""}`], ["trash", `回收站${stats?.trashCount ? ` (${stats.trashCount})` : ""}`]] as [Tab, string][]).map(([v, label]) => (
            <button key={v} type="button" aria-pressed={tab === v} onClick={() => setTab(v)}
              className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-medium ${tab === v ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface)] text-[var(--dim)]"}`}>{label}</button>
          ))}
        </nav>

        {tab !== "shares" && (
          <>
            {/* 工具栏 */}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className="relative min-w-[180px] flex-1">
                <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dim)]" />
                <input aria-label="搜索文件" placeholder="搜索文件名…" value={query} onChange={(e) => setQuery(e.target.value)}
                  className={`${inputCls} pl-9`} />
              </label>
              <select aria-label="按类型筛选" value={kindFilter} onChange={(e) => setKindFilter(e.target.value as "all" | Kind)}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm">
                <option value="all">全部类型</option>
                {(Object.keys(KIND_META) as Kind[]).map((k) => <option key={k} value={k}>{KIND_META[k].label}</option>)}
              </select>
              <select aria-label="排序方式" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm">
                <option value="recent">最近更新</option><option value="name">按名称</option><option value="size">按大小</option>
              </select>
              <div className="flex rounded-lg bg-[var(--surface)] p-0.5">
                <button type="button" aria-label="网格视图" aria-pressed={view === "grid"} onClick={() => setView("grid")}
                  className={`rounded-md p-2 ${view === "grid" ? "bg-[var(--surface2)]" : "text-[var(--dim)]"}`}><Grid2x2 size={17} /></button>
                <button type="button" aria-label="列表视图" aria-pressed={view === "list"} onClick={() => setView("list")}
                  className={`rounded-md p-2 ${view === "list" ? "bg-[var(--surface2)]" : "text-[var(--dim)]"}`}><LayoutList size={17} /></button>
              </div>
              {tab === "files" && (
                <button type="button" className={`${btn} bg-[var(--surface)] text-[var(--accent)]`}
                  onClick={() => setPromptState({ title: "新建文件夹", value: "", onOk: (v) => createFolder.mutate({ name: v, parentId: folderId }) })}>
                  <FolderPlus size={17} />新建文件夹
                </button>
              )}
              {tab === "trash" && (stats?.trashCount ?? 0) > 0 && (
                <button type="button" className={`${btn} bg-[var(--surface)] text-[var(--red)]`}
                  onClick={() => setConfirmState({ text: "清空回收站？其中文件将被彻底删除，不可恢复。", onOk: () => emptyTrash.mutate({}) })}>
                  <Trash2 size={16} />清空回收站
                </button>
              )}
            </div>

            {/* 面包屑 */}
            {tab === "files" && !searching && (
              <div className="mt-3 flex flex-wrap items-center gap-1 text-sm">
                <button type="button" className="rounded px-1.5 py-1 font-medium text-[var(--accent)]" onClick={() => setFolderId(null)}>根目录</button>
                {folderPath.map((f) => (
                  <span key={f.id} className="flex items-center gap-1">
                    <ChevronRight size={14} className="text-[var(--dim)]" />
                    <button type="button" className="rounded px-1.5 py-1 font-medium text-[var(--accent)]" onClick={() => setFolderId(f.id)}>{f.name}</button>
                  </span>
                ))}
                {folderId !== null && (
                  <button type="button" className="ml-2 inline-flex items-center gap-1 text-xs text-[var(--dim)]"
                    onClick={() => setFolderId(folderPath[folderPath.length - 2]?.id ?? null)}><ArrowLeft size={13} />返回上级</button>
                )}
              </div>
            )}
            {searching && tab === "files" && <p className="mt-3 text-xs text-[var(--dim)]">在全部文件中搜索到 {searchAllFiles.length} 个结果</p>}

            {state.isPending && <p className="py-16 text-center text-sm text-[var(--dim)]">正在打开云盘…</p>}
            {state.error && <p className="py-16 text-center text-sm text-[var(--red)]">加载失败，请下拉刷新重试</p>}

            {data && (
              <>
                {/* 文件夹 */}
                {tab === "files" && !searching && visibleFolders.length > 0 && (
                  <div className={view === "grid" ? "mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" : "mt-4 space-y-2"}>
                    {visibleFolders.map((f) => {
                      const count = files.filter((x) => x.folderId === f.id && !x.trashedAt).length
                        + folders.filter((x) => x.parentId === f.id).length;
                      return (
                        <div key={f.id} className="rounded-2xl bg-[var(--surface)] p-4 shadow-sm">
                          <button type="button" aria-label={`打开文件夹 ${f.name}`} className="block w-full text-left" onClick={() => setFolderId(f.id)}>
                            <Folder size={36} color="#f59e0b" fill="#f59e0b33" strokeWidth={1.4} />
                            <p className="mt-2 truncate text-sm font-semibold">{f.name}</p>
                            <p className="text-xs text-[var(--dim)]">{count} 项</p>
                          </button>
                          <div className="mt-1 flex gap-0.5">
                            <button type="button" aria-label={`重命名文件夹 ${f.name}`} className={iconBtn}
                              onClick={() => setPromptState({ title: "重命名文件夹", value: f.name, onOk: (v) => renameFolder.mutate({ id: f.id, name: v }) })}><Pencil size={15} /></button>
                            <button type="button" aria-label={`删除文件夹 ${f.name}`} className={iconBtn}
                              onClick={() => setConfirmState({ text: `删除文件夹「${f.name}」？里面的文件和子文件夹会移到上级目录，不会被删除。`, onOk: () => deleteFolder.mutate({ id: f.id }) })}><Trash2 size={15} /></button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* 文件 */}
                {(tab === "files" ? searchAllFiles : visibleFiles).length === 0 ? (
                  <div className="py-16 text-center">
                    <p className="text-sm text-[var(--dim)]">
                      {tab === "trash" ? "回收站是空的，删除的文件会在这里保留 30 天。"
                        : tab === "starred" ? "还没有收藏的文件，点文件上的星标即可收藏。"
                        : searching ? "没有找到符合条件的文件。"
                        : "这里还没有文件，把文件拖到上方区域即可上传。"}
                    </p>
                  </div>
                ) : view === "grid" ? (
                  <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                    {(tab === "files" ? searchAllFiles : visibleFiles).map((f) => (
                      <div key={f.id} className="flex flex-col rounded-2xl bg-[var(--surface)] p-4 shadow-sm">
                        <button type="button" aria-label={`预览 ${f.name}`} className="block text-left" onClick={() => openPreview(f)}>
                          <KindIcon kind={kindOf(f)} size={38} />
                          <p className="mt-2 line-clamp-2 break-all text-sm font-semibold leading-snug">{f.name}</p>
                        </button>
                        <p className="mt-1 text-xs tabular-nums text-[var(--dim)]">{fmtSize(f.size)} · {fmtDate(f.updatedAt)}</p>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {f.isRef && <span className="rounded-full bg-[var(--surface2)] px-2 py-0.5 text-[11px] font-medium text-[var(--green)]">去重副本 · 不占空间</span>}
                          {f.starred && <span className="rounded-full bg-[var(--surface2)] px-2 py-0.5 text-[11px] font-medium text-[var(--amber)]">已收藏</span>}
                        </div>
                        <div className="mt-auto pt-2">{fileActions(f)}</div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <ul className="mt-4 divide-y divide-[var(--border)] rounded-2xl bg-[var(--surface)] shadow-sm">
                    {(tab === "files" ? searchAllFiles : visibleFiles).map((f) => (
                      <li key={f.id} className="flex items-center gap-3 px-4 py-3">
                        <KindIcon kind={kindOf(f)} size={26} />
                        <button type="button" aria-label={`预览 ${f.name}`} className="min-w-0 flex-1 text-left" onClick={() => openPreview(f)}>
                          <p className="truncate text-sm font-medium">{f.name}{f.isRef && <span className="ml-2 text-[11px] text-[var(--green)]">去重副本</span>}</p>
                          <p className="text-xs tabular-nums text-[var(--dim)]">{fmtSize(f.size)} · {fmtDate(f.updatedAt)}</p>
                        </button>
                        {fileActions(f)}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        )}

        {/* 分享页 */}
        {tab === "shares" && (
          <div className="mt-4 space-y-4">
            <section className="rounded-2xl bg-[var(--surface)] p-5 shadow-sm">
              <h2 className="flex items-center gap-2 text-base font-bold"><KeyRound size={18} className="text-[var(--accent)]" />凭分享码提取文件</h2>
              <p className="mt-1 text-xs text-[var(--dim)]">把分享码发给对方，对方打开这个云盘、在这里输入分享码（和提取密码）即可下载，过期自动失效。</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <input {...FIELDS.accessShare.code} aria-label="分享码" placeholder="分享码（8位）" value={accessCode}
                  onChange={(e) => setAccessCode(e.target.value.toUpperCase())}
                  className="min-w-[150px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 font-mono text-sm tracking-widest outline-none focus:border-[var(--accent)]" />
                <input {...FIELDS.accessShare.password} aria-label="提取密码" placeholder="提取密码（没有可空）" value={accessPw}
                  onChange={(e) => setAccessPw(e.target.value)}
                  className="min-w-[150px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]" />
                <button type="button" disabled={!accessCode.trim() || accessShare.isPending}
                  className={`${btn} bg-[var(--accent)] text-[var(--on-accent)] disabled:opacity-50`}
                  onClick={() => accessShare.mutate({ code: accessCode.trim(), password: accessPw || undefined })}>
                  {accessShare.isPending ? "提取中…" : "提取文件"}
                </button>
              </div>
              {accessResult && (
                <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl bg-[var(--surface2)] px-4 py-3">
                  <FileText size={22} className="text-[var(--accent)]" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{accessResult.name}</p>
                    <p className="text-xs tabular-nums text-[var(--dim)]">{fmtSize(accessResult.size)} · 分享{remainText(accessResult.expiresAt)}</p>
                  </div>
                  <a href={accessResult.url} download={accessResult.name} target="_blank" rel="noreferrer"
                    className={`${btn} bg-[var(--accent)] text-[var(--on-accent)]`}><Download size={16} />下载</a>
                </div>
              )}
            </section>

            <section>
              <h2 className="mb-2 flex items-center gap-2 text-base font-bold"><Link2 size={18} className="text-[var(--accent)]" />我的分享</h2>
              {shares.length === 0 ? (
                <p className="rounded-2xl bg-[var(--surface)] p-5 text-sm text-[var(--dim)]">还没有分享过文件。在文件上点分享图标，即可生成限时分享码。</p>
              ) : (
                <ul className="space-y-2">
                  {shares.map((s) => {
                    const expired = new Date(s.expiresAt).getTime() <= Date.now();
                    const dead = s.revoked || expired;
                    return (
                      <li key={s.id} className={`rounded-2xl bg-[var(--surface)] p-4 shadow-sm ${dead ? "opacity-60" : ""}`}>
                        <div className="flex flex-wrap items-center gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold">{s.fileName}</p>
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-[var(--dim)]">
                              <span className="font-mono tracking-widest text-[var(--text)]">{s.code}</span>
                              {s.hasPassword && <span>需提取密码</span>}
                              <span>已提取 {s.downloads} 次</span>
                              <span className={dead ? "text-[var(--red)]" : "text-[var(--amber)]"}>
                                {s.revoked ? "已撤销" : expired ? "已过期" : remainText(s.expiresAt)}
                              </span>
                            </p>
                          </div>
                          {!dead && (
                            <>
                              <button type="button" className={`${btn} bg-[var(--surface2)]`} onClick={() => copyText(s.code, `share-${s.id}`)}>
                                {copied === `share-${s.id}` ? <Check size={15} /> : <Copy size={15} />}复制分享码
                              </button>
                              <button type="button" className={`${btn} bg-[var(--surface2)] text-[var(--red)]`}
                                onClick={() => setConfirmState({ text: `撤销分享码 ${s.code}？对方将立刻无法再提取。`, onOk: () => revokeShare.mutate({ id: s.id }) })}>撤销</button>
                            </>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}
      </main>

      {/* 预览 */}
      {preview && (
        <Modal title={preview.file.name} onClose={() => setPreview(null)}>
          <div className="max-h-[65vh] overflow-auto">
            {kindOf(preview.file) === "image" && <img src={preview.url} alt={preview.file.name} className="mx-auto max-h-[60vh] rounded-lg object-contain" />}
            {kindOf(preview.file) === "video" && <video src={preview.url} controls className="mx-auto max-h-[60vh] w-full rounded-lg" />}
            {kindOf(preview.file) === "audio" && <audio src={preview.url} controls className="w-full" />}
            {kindOf(preview.file) === "pdf" && (
              <PdfViewer src={preview.url} ariaLabel={`预览 ${preview.file.name}`}
                labels={{ loading: "正在加载 PDF…", loadError: "PDF 加载失败", pageError: "这一页渲染失败", previousPage: "上一页", nextPage: "下一页", navigationAriaLabel: "PDF 翻页", pageIndicator: (p, t) => `第 ${p} / ${t} 页`, pageAriaLabel: (p, t) => `PDF 第 ${p} 页，共 ${t} 页` }} />
            )}
            {kindOf(preview.file) === "text" && preview.text !== undefined && (
              <pre className="whitespace-pre-wrap break-words rounded-lg bg-[var(--bg)] p-3 text-sm">{preview.text}</pre>
            )}
            {!["image", "video", "audio", "pdf"].includes(kindOf(preview.file)) && preview.text === undefined && (
              <div className="py-8 text-center">
                <KindIcon kind={kindOf(preview.file)} size={52} />
                <p className="mt-3 text-sm text-[var(--dim)]">这种文件暂不支持在线预览，下载后查看。</p>
              </div>
            )}
          </div>
          <p className="mt-3 text-xs tabular-nums text-[var(--dim)]">{fmtSize(preview.file.size)} · {preview.file.mime} · 更新于 {fmtDate(preview.file.updatedAt)}</p>
          <div className="mt-4 flex gap-2">
            <button type="button" className={`${btn} flex-1 justify-center bg-[var(--accent)] text-[var(--on-accent)]`} onClick={() => download(preview.file)}><Download size={16} />下载</button>
            <button type="button" className={`${btn} flex-1 justify-center bg-[var(--surface2)]`}
              onClick={() => { setShareFor(preview.file); setCreatedShare(null); setPreview(null); }}><Share2 size={16} />限时分享</button>
          </div>
        </Modal>
      )}

      {/* 创建分享 */}
      {shareFor && (
        <Modal title={`分享「${shareFor.name}」`} onClose={() => setShareFor(null)}>
          {!createdShare ? (
            <>
              <label className="block text-sm font-medium">有效期
                <select aria-label="分享有效期" value={shareHours} onChange={(e) => setShareHours(Number(e.target.value))} className={`${inputCls} mt-1`}>
                  <option value={1}>1 小时</option><option value={6}>6 小时</option>
                  <option value={24}>24 小时</option><option value={72}>3 天</option>
                  <option value={168}>7 天</option><option value={720}>30 天</option>
                </select>
              </label>
              <label className="mt-3 block text-sm font-medium">提取密码（可选）
                <input {...FIELDS.createShare.password} aria-label="提取密码" value={sharePw} placeholder="不设则凭分享码直接提取"
                  onChange={(e) => setSharePw(e.target.value)} className={`${inputCls} mt-1`} />
              </label>
              <button type="button" disabled={createShare.isPending}
                className={`${btn} mt-4 w-full justify-center bg-[var(--accent)] text-[var(--on-accent)] disabled:opacity-50`}
                onClick={() => createShare.mutate({ fileId: shareFor.id, hours: shareHours, password: sharePw || undefined })}>
                <Clock size={16} />{createShare.isPending ? "生成中…" : "生成限时分享码"}
              </button>
            </>
          ) : (
            <div className="text-center">
              <p className="text-sm text-[var(--dim)]">分享码（{remainText(createdShare.expiresAt)}，到期自动失效）</p>
              <p className="my-3 font-mono text-3xl font-bold tracking-[0.3em]">{createdShare.code}</p>
              {sharePw && <p className="text-sm">提取密码：<span className="font-mono font-semibold">{sharePw}</span></p>}
              <p className="mt-2 text-xs text-[var(--dim)]">对方打开这个云盘，在「分享」页输入分享码即可提取。</p>
              <div className="mt-4 flex gap-2">
                <button type="button" className={`${btn} flex-1 justify-center bg-[var(--accent)] text-[var(--on-accent)]`}
                  onClick={() => copyText(sharePw ? `分享码：${createdShare.code}，提取密码：${sharePw}` : `分享码：${createdShare.code}`, "created")}>
                  {copied === "created" ? <Check size={16} /> : <Copy size={16} />}复制分享信息
                </button>
                <button type="button" className={`${btn} flex-1 justify-center bg-[var(--surface2)]`} onClick={() => setShareFor(null)}>完成</button>
              </div>
            </div>
          )}
        </Modal>
      )}

      {/* 移动 */}
      {moveFor && (
        <Modal title={`移动「${moveFor.name}」到`} onClose={() => setMoveFor(null)}>
          <ul className="max-h-[50vh] space-y-1 overflow-auto">
            <li><button type="button" className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm hover:bg-[var(--surface2)]"
              onClick={() => { moveFile.mutate({ id: moveFor.id, folderId: null }); setMoveFor(null); }}>
              <Folder size={18} color="#f59e0b" />根目录{moveFor.folderId === null && <span className="text-xs text-[var(--dim)]">（当前）</span>}</button></li>
            {folders.map((f) => {
              const depth = (() => { let d = 0; let cur: FolderT | undefined = f; while (cur?.parentId) { d++; cur = folders.find((x) => x.id === cur?.parentId); } return d; })();
              return (
                <li key={f.id}><button type="button" className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm hover:bg-[var(--surface2)]"
                  style={{ paddingLeft: 12 + depth * 18 }}
                  onClick={() => { moveFile.mutate({ id: moveFor.id, folderId: f.id }); setMoveFor(null); }}>
                  <Folder size={18} color="#f59e0b" />{f.name}{moveFor.folderId === f.id && <span className="text-xs text-[var(--dim)]">（当前）</span>}</button></li>
              );
            })}
          </ul>
          {folders.length === 0 && <p className="mt-2 text-xs text-[var(--dim)]">还没有文件夹，先在文件页新建一个。</p>}
        </Modal>
      )}

      {/* 输入弹窗 */}
      {promptState && (
        <Modal title={promptState.title} onClose={() => setPromptState(null)}>
          <PromptForm initial={promptState.value} onCancel={() => setPromptState(null)}
            onOk={(v) => { promptState.onOk(v); setPromptState(null); }} />
        </Modal>
      )}

      {/* 确认弹窗 */}
      {confirmState && (
        <Modal title="请确认" onClose={() => setConfirmState(null)}>
          <p className="text-sm">{confirmState.text}</p>
          <div className="mt-4 flex gap-2">
            <button type="button" className={`${btn} flex-1 justify-center bg-[var(--surface2)]`} onClick={() => setConfirmState(null)}>取消</button>
            <button type="button" className={`${btn} flex-1 justify-center bg-[var(--red)] text-white`}
              onClick={() => { confirmState.onOk(); setConfirmState(null); }}>确定</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="max-h-[92vh] w-full max-w-lg overflow-auto rounded-t-2xl bg-[var(--surface)] p-5 pb-safe text-[var(--text)] shadow-xl sm:rounded-2xl">
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2 className="min-w-0 break-all text-base font-bold">{title}</h2>
          <button type="button" aria-label="关闭" className="shrink-0 rounded-lg p-1.5 text-[var(--dim)] hover:bg-[var(--surface2)]" onClick={onClose}><X size={19} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function PromptForm({ initial, onOk, onCancel }: { initial: string; onOk: (v: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const btn = "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium";
  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      if (!value.trim()) { setError("名称不能为空"); return; }
      onOk(value.trim());
    }}>
      <input aria-label="名称" autoFocus value={value} onChange={(e) => { setValue(e.target.value); setError(""); }}
        className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]" />
      {error && <p role="alert" className="mt-1 text-xs text-[var(--red)]">{error}</p>}
      <div className="mt-4 flex gap-2">
        <button type="button" className={`${btn} flex-1 bg-[var(--surface2)]`} onClick={onCancel}>取消</button>
        <button type="submit" className={`${btn} flex-1 bg-[var(--accent)] text-[var(--on-accent)]`}>确定</button>
      </div>
    </form>
  );
}
