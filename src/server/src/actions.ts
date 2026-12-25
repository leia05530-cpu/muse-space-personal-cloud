import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";

const fileOut = z.object({
  id: z.number(), name: z.string(), folderId: z.number().nullable(),
  size: z.number(), mime: z.string(), hash: z.string(),
  starred: z.boolean(), isRef: z.boolean(),
  trashedAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
const folderOut = z.object({ id: z.number(), name: z.string(), parentId: z.number().nullable(), createdAt: z.string() });
const shareOut = z.object({
  id: z.number(), fileId: z.number(), fileName: z.string(), code: z.string(),
  hasPassword: z.boolean(), expiresAt: z.string(), revoked: z.boolean(),
  downloads: z.number(), createdAt: z.string(),
});
const ok = z.object({ ok: z.literal(true) });

type FileRow = typeof schema.files.$inferSelect;

// 个人云盘只有主人能浏览和管理；分享对象只能凭分享码走 accessShare 提取。
// 必须是有已验证身份的主人（含主人委托的 agent）；访客只能走 accessShare。
function requireOwner(ctx: Ctx) {
  if (!ctx.viewer?.isOwner) throw new Error("只有云盘主人可以进行此操作");
}
function isOwner(ctx: Ctx): boolean { return ctx.viewer?.isOwner === true; }
const toFile = (r: FileRow) => ({
  id: r.id, name: r.name, folderId: r.folderId, size: r.size, mime: r.mime, hash: r.hash,
  starred: r.starred === 1, isRef: r.isRef === 1,
  trashedAt: r.trashedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const buf = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function uniqueName(ctx: Ctx, folderId: number | null, name: string, excludeId?: number): Promise<string> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.files);
  const taken = new Set(rows.filter((r) => r.folderId === folderId && !r.trashedAt && r.id !== excludeId).map((r) => r.name));
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; i < 1000; i++) {
    const cand = `${base} (${i})${ext}`;
    if (!taken.has(cand)) return cand;
  }
  return `${base} (${Date.now()})${ext}`;
}

async function deleteFileRow(ctx: Ctx, row: FileRow) {
  const db = ctx.db<typeof schema>();
  const all = await db.select().from(schema.files);
  const refs = all.filter((r) => r.blobKey === row.blobKey && r.id !== row.id);
  await db.delete(schema.shares).where(eq(schema.shares.fileId, row.id));
  await db.delete(schema.files).where(eq(schema.files.id, row.id));
  if (refs.length === 0) await ctx.blobs.delete(row.blobKey).catch(() => undefined);
}

async function purgeExpiredTrash(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  const rows = await db.select().from(schema.files);
  for (const r of rows) {
    if (r.trashedAt && r.trashedAt.getTime() < cutoff) await deleteFileRow(ctx, r);
  }
}

export const Actions = {
  getState: defineAction({
    description: "返回全部文件夹、文件、分享记录与存储统计，并清理超过30天的回收站文件。",
    request: z.object({}),
    response: z.object({
      isOwner: z.boolean(),
      folders: z.array(folderOut), files: z.array(fileOut), shares: z.array(shareOut),
      stats: z.object({
        fileCount: z.number(), folderCount: z.number(), trashCount: z.number(),
        logicalBytes: z.number(), physicalBytes: z.number(), savedBytes: z.number(),
        activeShares: z.number(),
      }),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return {
          isOwner: false, folders: [], files: [], shares: [],
          stats: { fileCount: 0, folderCount: 0, trashCount: 0, logicalBytes: 0, physicalBytes: 0, savedBytes: 0, activeShares: 0 },
        };
      }
      await purgeExpiredTrash(ctx);
      const db = ctx.db<typeof schema>();
      const [folderRows, fileRows, shareRows] = await Promise.all([
        db.select().from(schema.folders).orderBy(asc(schema.folders.name)),
        db.select().from(schema.files).orderBy(desc(schema.files.updatedAt)),
        db.select().from(schema.shares).orderBy(desc(schema.shares.id)),
      ]);
      const active = fileRows.filter((r) => !r.trashedAt);
      const logical = active.reduce((s, r) => s + r.size, 0);
      const physical = fileRows.filter((r) => r.isRef === 0).reduce((s, r) => s + r.size, 0);
      const now = Date.now();
      return {
        isOwner: true,
        folders: folderRows.map((r) => ({ id: r.id, name: r.name, parentId: r.parentId, createdAt: r.createdAt.toISOString() })),
        files: fileRows.map(toFile),
        shares: shareRows.map((r) => ({
          id: r.id, fileId: r.fileId,
          fileName: fileRows.find((f) => f.id === r.fileId)?.name ?? "（文件已删除）",
          code: r.code, hasPassword: !!r.passwordHash,
          expiresAt: r.expiresAt.toISOString(), revoked: r.revoked === 1,
          downloads: r.downloads, createdAt: r.createdAt.toISOString(),
        })),
        stats: {
          fileCount: active.length, folderCount: folderRows.length,
          trashCount: fileRows.length - active.length,
          logicalBytes: logical, physicalBytes: physical,
          savedBytes: Math.max(0, logical - active.filter((r) => r.isRef === 0).reduce((s, r) => s + r.size, 0)),
          activeShares: shareRows.filter((r) => r.revoked === 0 && r.expiresAt.getTime() > now).length,
        },
      };
    },
  }),

  createFolder: defineAction({
    description: "在指定目录下新建文件夹。",
    request: z.object({ name: z.string().trim().min(1, "文件夹名不能为空").max(80), parentId: z.number().int().nullable() }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.insert(schema.folders).values({ name: args.name, parentId: args.parentId }).returning();
      if (!row) throw new Error("新建文件夹失败");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  renameFolder: defineAction({
    description: "重命名文件夹。",
    request: z.object({ id: z.number().int(), name: z.string().trim().min(1, "文件夹名不能为空").max(80) }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      await ctx.db<typeof schema>().update(schema.folders).set({ name: args.name }).where(eq(schema.folders.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteFolder: defineAction({
    description: "删除文件夹，其中的文件与子文件夹上移到上级目录。",
    request: z.object({ id: z.number().int() }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [folder] = await db.select().from(schema.folders).where(eq(schema.folders.id, args.id));
      if (!folder) throw new Error("文件夹不存在");
      await db.update(schema.files).set({ folderId: folder.parentId }).where(eq(schema.files.folderId, args.id));
      await db.update(schema.folders).set({ parentId: folder.parentId }).where(eq(schema.folders.parentId, args.id));
      await db.delete(schema.folders).where(eq(schema.folders.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  uploadFile: defineAction({
    description: "上传一个文件（base64，单文件上限12MB）；按内容哈希去重，重复内容只存一份，mode=skip时重复直接跳过。",
    request: z.object({
      name: z.string().trim().min(1).max(200),
      mime: z.string().max(120),
      folderId: z.number().int().nullable(),
      dataBase64: z.string().min(1).max(17_000_000),
      mode: z.enum(["keep", "skip"]).default("keep"),
    }),
    response: z.object({
      status: z.enum(["stored", "deduped", "skipped"]),
      file: fileOut.nullable(), duplicateOf: z.string().nullable(), savedBytes: z.number(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const bytes = decodeBase64(args.dataBase64);
      if (bytes.length > 12 * 1024 * 1024) throw new Error("单文件不能超过 12MB");
      const hash = await sha256Hex(bytes);
      const db = ctx.db<typeof schema>();
      const all = await db.select().from(schema.files);
      const existing = all.find((r) => r.hash === hash && !r.trashedAt) ?? all.find((r) => r.hash === hash);
      if (existing && args.mode === "skip") {
        return { status: "skipped" as const, file: null, duplicateOf: existing.name, savedBytes: bytes.length };
      }
      const name = await uniqueName(ctx, args.folderId, args.name);
      const mime = args.mime || "application/octet-stream";
      let blobKey: string; let isRef = 0;
      if (existing) { blobKey = existing.blobKey; isRef = 1; }
      else {
        blobKey = `files/${hash.slice(0, 16)}-${crypto.randomUUID()}`;
        await ctx.blobs.put(blobKey, bytes, { contentType: mime });
      }
      const [row] = await db.insert(schema.files).values({
        name, folderId: args.folderId, blobKey, hash, size: bytes.length, mime, isRef,
      }).returning();
      if (!row) throw new Error("上传失败");
      ctx.invalidateQueries();
      return {
        status: existing ? ("deduped" as const) : ("stored" as const),
        file: toFile(row), duplicateOf: existing?.name ?? null,
        savedBytes: existing ? bytes.length : 0,
      };
    },
  }),

  renameFile: defineAction({
    description: "重命名文件（同目录重名自动加序号）。",
    request: z.object({ id: z.number().int(), name: z.string().trim().min(1, "文件名不能为空").max(200) }),
    response: z.object({ name: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.files).where(eq(schema.files.id, args.id));
      if (!row) throw new Error("文件不存在");
      const name = await uniqueName(ctx, row.folderId, args.name, row.id);
      await db.update(schema.files).set({ name, updatedAt: new Date() }).where(eq(schema.files.id, args.id));
      ctx.invalidateQueries();
      return { name };
    },
  }),

  moveFile: defineAction({
    description: "把文件移动到另一个文件夹（null为根目录）。",
    request: z.object({ id: z.number().int(), folderId: z.number().int().nullable() }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.files).where(eq(schema.files.id, args.id));
      if (!row) throw new Error("文件不存在");
      const name = await uniqueName(ctx, args.folderId, row.name, row.id);
      await db.update(schema.files).set({ folderId: args.folderId, name, updatedAt: new Date() }).where(eq(schema.files.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleStar: defineAction({
    description: "收藏或取消收藏文件。",
    request: z.object({ id: z.number().int() }),
    response: z.object({ starred: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.files).where(eq(schema.files.id, args.id));
      if (!row) throw new Error("文件不存在");
      const starred = row.starred === 1 ? 0 : 1;
      await db.update(schema.files).set({ starred }).where(eq(schema.files.id, args.id));
      ctx.invalidateQueries();
      return { starred: starred === 1 };
    },
  }),

  trashFile: defineAction({
    description: "把文件移入回收站（30天后自动彻底删除）。",
    request: z.object({ id: z.number().int() }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      await ctx.db<typeof schema>().update(schema.files)
        .set({ trashedAt: new Date(), updatedAt: new Date() }).where(eq(schema.files.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  restoreFile: defineAction({
    description: "从回收站恢复文件。",
    request: z.object({ id: z.number().int() }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.files).where(eq(schema.files.id, args.id));
      if (!row) throw new Error("文件不存在");
      const name = await uniqueName(ctx, row.folderId, row.name, row.id);
      await db.update(schema.files).set({ trashedAt: null, name, updatedAt: new Date() }).where(eq(schema.files.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteFileForever: defineAction({
    description: "彻底删除文件；若有去重副本引用同一份内容，只删这一条记录。",
    request: z.object({ id: z.number().int() }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.files).where(eq(schema.files.id, args.id));
      if (!row) throw new Error("文件不存在");
      await deleteFileRow(ctx, row);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  emptyTrash: defineAction({
    description: "清空回收站，彻底删除其中全部文件。",
    request: z.object({}),
    response: z.object({ removed: z.number() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = (await db.select().from(schema.files)).filter((r) => r.trashedAt);
      for (const r of rows) await deleteFileRow(ctx, r);
      ctx.invalidateQueries();
      return { removed: rows.length };
    },
  }),

  getFileUrl: defineAction({
    description: "获取文件的临时访问地址，用于预览或下载。",
    request: z.object({ id: z.number().int() }),
    response: z.object({ url: z.string(), name: z.string(), mime: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.files).where(eq(schema.files.id, args.id));
      if (!row) throw new Error("文件不存在");
      const url = await ctx.blobs.getUrl(row.blobKey, { expiresInSeconds: 3600 });
      return { url, name: row.name, mime: row.mime };
    },
  }),

  createShare: defineAction({
    description: "为文件创建限时分享码，可选提取密码，到期后自动失效。",
    request: z.object({
      fileId: z.number().int(),
      hours: z.number().int().min(1).max(24 * 30),
      password: z.string().max(32).optional(),
    }),
    response: z.object({ share: shareOut }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [file] = await db.select().from(schema.files).where(eq(schema.files.id, args.fileId));
      if (!file || file.trashedAt) throw new Error("文件不存在或在回收站中");
      const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      let code = "";
      for (let attempt = 0; attempt < 20 && !code; attempt++) {
        const cand = Array.from(crypto.getRandomValues(new Uint8Array(8)))
          .map((b) => alphabet[b % alphabet.length]).join("");
        const [dup] = await db.select().from(schema.shares).where(eq(schema.shares.code, cand));
        if (!dup) code = cand;
      }
      if (!code) throw new Error("生成分享码失败，请重试");
      const passwordHash = args.password ? await sha256Hex(`${code}:${args.password}`) : null;
      const [row] = await db.insert(schema.shares).values({
        fileId: args.fileId, code, passwordHash,
        expiresAt: new Date(Date.now() + args.hours * 3600 * 1000),
      }).returning();
      if (!row) throw new Error("创建分享失败");
      ctx.invalidateQueries();
      return {
        share: {
          id: row.id, fileId: row.fileId, fileName: file.name, code: row.code,
          hasPassword: !!row.passwordHash, expiresAt: row.expiresAt.toISOString(),
          revoked: false, downloads: 0, createdAt: row.createdAt.toISOString(),
        },
      };
    },
  }),

  revokeShare: defineAction({
    description: "立即撤销一个分享码。",
    request: z.object({ id: z.number().int() }),
    response: ok,
    async handler(ctx, args): Promise<z.infer<typeof ok>> {
      requireOwner(ctx);
      await ctx.db<typeof schema>().update(schema.shares).set({ revoked: 1 }).where(eq(schema.shares.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  accessShare: defineAction({
    description: "凭分享码（和提取密码）换取文件的临时下载地址；过期或已撤销的分享码会被拒绝。",
    request: z.object({ code: z.string().trim().min(4).max(16), password: z.string().max(32).optional() }),
    response: z.object({
      name: z.string(), mime: z.string(), size: z.number(), url: z.string(), expiresAt: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const code = args.code.toUpperCase();
      const [share] = await db.select().from(schema.shares).where(eq(schema.shares.code, code));
      if (!share) throw new Error("分享码不存在，请核对后重试");
      if (share.revoked === 1) throw new Error("这个分享已被撤销");
      if (share.expiresAt.getTime() <= Date.now()) throw new Error("这个分享已过期");
      if (share.passwordHash) {
        const hash = await sha256Hex(`${code}:${args.password ?? ""}`);
        if (hash !== share.passwordHash) throw new Error("提取密码不正确");
      }
      const [file] = await db.select().from(schema.files).where(eq(schema.files.id, share.fileId));
      if (!file || file.trashedAt) throw new Error("分享的文件已被删除");
      await db.update(schema.shares).set({ downloads: share.downloads + 1 }).where(eq(schema.shares.id, share.id));
      const remain = Math.max(60, Math.floor((share.expiresAt.getTime() - Date.now()) / 1000));
      const url = await ctx.blobs.getUrl(file.blobKey, { expiresInSeconds: Math.min(remain, 3600) });
      ctx.invalidateQueries();
      return { name: file.name, mime: file.mime, size: file.size, url, expiresAt: share.expiresAt.toISOString() };
    },
  }),
} satisfies ActionsModule;
