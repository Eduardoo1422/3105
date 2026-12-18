import { db, PrismaClient } from '../db/index';
import { config } from '../config';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/** Error carrying an HTTP status so controllers can map it faithfully. */
const serviceError = (status: number, message: string): Error =>
  Object.assign(new Error(message), { status });

export class FeatureService {
  static async exists(id: string) {
    const feature = await db.feature.findUnique({ where: { id } });
    return !!feature;
  }

  static async getAll() {
    return await db.feature.findMany({
      where: { enabled: true, category: { enabled: true }, deletedAt: null },
      include: {
        resources: {
          include: { versions: { orderBy: { createdAt: 'desc' }, take: 1 } }
        }
      }
    });
  }

  /**
   * Admin listing: EVERY patch, including disabled and archived (removed)
   * ones, so the panel can show availability and offer restore. The public
   * catalog (`getAll`/bootstrap) never sees archived patches.
   */
  static async listForAdmin() {
    return await db.feature.findMany({
      include: {
        category: { select: { id: true, name: true, enabled: true } },
        resources: {
          include: { versions: { orderBy: { createdAt: 'desc' } } }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  /** Full patch detail: permanent id, metadata, resources and ALL versions. */
  static async getDetail(id: string) {
    return await db.feature.findUnique({
      where: { id },
      include: {
        category: { select: { id: true, name: true, enabled: true } },
        resources: {
          include: { versions: { orderBy: { createdAt: 'desc' } } }
        }
      }
    });
  }

  static async create(data: { name: string, description: string, categoryId: string, iconName: string, enabled: boolean, status?: string }) {
    return await db.feature.create({ data });
  }

  static async update(id: string, data: { name?: string, description?: string, categoryId?: string, iconName?: string, enabled?: boolean, status?: string }) {
    const before = await db.feature.findUnique({ where: { id }, include: { resources: true } });
    if (!before) throw serviceError(404, 'Feature not found');
    // Missão 17: feature arquivada (deletedAt) não pode ser atualizada —
    // sem esta guarda, re-habilitar por API fazia o patch voltar a ser
    // baixável por id direto, invisível no catálogo do painel.
    if (before.deletedAt) throw serviceError(409, 'Feature is archived — restore it before editing');
    const feature = await db.feature.update({ where: { id }, data });
    // Keep the published iOS catalog coherent with the edit: rename, new
    // description/icon, availability and operational status are mirrored onto
    // the linked elements (best effort — a patch that was never published has
    // no elements to update), bumping publishedVersion only on real changes.
    const syncPatch: { enabled?: boolean; status?: string; name?: string; description?: string; icon?: string } = {};
    if (typeof data.enabled === 'boolean' && data.enabled !== before.enabled) syncPatch.enabled = data.enabled;
    if (typeof data.status === 'string' && data.status !== before.status) syncPatch.status = data.status;
    if (typeof data.name === 'string' && data.name !== before.name) syncPatch.name = data.name;
    if (typeof data.description === 'string' && data.description !== before.description) syncPatch.description = data.description;
    if (typeof data.iconName === 'string' && data.iconName !== before.iconName) syncPatch.icon = data.iconName;
    if (Object.keys(syncPatch).length > 0) {
      await ConfigService.syncPatchMetadata(before.resources.map(r => r.id), syncPatch);
    }
    return feature;
  }

  /**
   * SAFE REMOVAL (never destroys data):
   *  1. Blocks (409 PATCH_ENABLED) while the patch is still available —
   *     the operator must disable it first, guaranteeing the catalog stops
   *     serving it before removal.
   *  2. Removes the patch's elements from the published AND draft iOS
   *     catalogs (AppConfig), so devices stop seeing it after sync.
   *  3. Flags the feature with `deletedAt` (archived) — resources, version
   *     rows and stored files are ALL preserved and restorable.
   *  4. Reports recent downloads (last 48h) as evidence of active device use.
   */
  static async delete(id: string) {
    const feature = await db.feature.findUnique({ where: { id }, include: { resources: true } });
    if (!feature) throw serviceError(404, 'Feature not found');
    if (feature.deletedAt) throw serviceError(409, 'Feature already removed');
    if (feature.enabled) {
      throw serviceError(409, 'PATCH_ENABLED: disable availability before removing this patch');
    }

    const resourceIds = feature.resources.map(r => r.id);
    const removedElements = await ConfigService.removePatchElements(resourceIds);

    await db.feature.update({
      where: { id },
      data: { deletedAt: new Date(), enabled: false }
    });

    const versionCount = await db.resourceVersion.count({
      where: { resourceId: { in: resourceIds } }
    });
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const recentDownloads = await db.auditLog.count({
      where: { action: 'RESOURCE_DOWNLOADED', targetId: { in: resourceIds }, createdAt: { gte: cutoff } }
    });

    return {
      removed: true,
      featureId: id,
      removedFromCatalog: removedElements,
      preserved: { resources: feature.resources.length, versions: versionCount },
      recentDownloads,
      restorableVia: `POST /api/v1/admin/feature/${id}/restore`
    };
  }

  /** Undo a safe removal: clears `deletedAt`. Availability stays as-is. */
  static async restore(id: string) {
    const feature = await db.feature.findUnique({ where: { id } });
    if (!feature) throw serviceError(404, 'Feature not found');
    if (!feature.deletedAt) throw serviceError(409, 'Feature is not removed');
    return await db.feature.update({ where: { id }, data: { deletedAt: null } });
  }
}

export class CategoryService {
  static async getAll() {
    return await db.category.findMany();
  }

  static async create(data: { name: string, slug: string, enabled: boolean }) {
    return await db.category.create({ data });
  }

  static async update(id: string, data: { name?: string, slug?: string, enabled?: boolean }) {
    const before = await db.category.findUnique({ where: { id } });
    if (!before) throw serviceError(404, 'Category not found');
    const category = await db.category.update({ where: { id }, data });
    // Availability changes must reach the published iOS catalog immediately —
    // otherwise the app keeps offering patches of a category the backend now
    // refuses (404 on download) with no way to tell why.
    await ConfigService.syncCategoryAvailability(category);
    return category;
  }
}

export class StorageService {
    /**
     * Validates that a storage key is a safe UUID-like value and resolves to a path
     * within the configured storage directory, preventing path traversal.
     */
    static validateStorageKey(storageKey: string): void {
        if (!storageKey || typeof storageKey !== 'string') {
            throw new Error('Invalid storage key: missing or non-string');
        }
        // Reject any path separators or parent references
        if (/[\/\\]/.test(storageKey) || storageKey === '..' || storageKey === '.') {
            throw new Error('Invalid storage key: contains path separators');
        }
        if (!/^[a-f0-9\-]+$/.test(storageKey.toLowerCase())) {
            throw new Error('Invalid storage key: must be alphanumeric (UUID format)');
        }
    }

    /**
     * Ensures the storage directory exists safely.
     */
    static ensureStoragePath(): void {
        try {
            fs.mkdirSync(config.storagePath, { recursive: true });
        } catch (e: any) {
            if (e.code !== 'EEXIST') throw e;
        }
    }

    static async saveFile(buffer: Buffer): Promise<{ storageKey: string; sha256: string }> {
        this.ensureStoragePath();

        const storageKey = crypto.randomUUID();
        const filePath = path.join(config.storagePath, storageKey);

        // Prevent path traversal - final check
        const resolvedPath = path.resolve(filePath);
        const resolvedStorage = path.resolve(config.storagePath);
        if (!resolvedPath.startsWith(resolvedStorage + path.sep) && resolvedPath !== resolvedStorage) {
            throw new Error('Invalid file path: path traversal detected');
        }

        // Write file atomically: write to temp then rename
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(tmpPath, buffer);
        fs.renameSync(tmpPath, filePath);

        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

        return { storageKey, sha256 };
    }

    static getFilePath(storageKey: string): string {
        this.validateStorageKey(storageKey);

        const filePath = path.join(config.storagePath, storageKey);
        const resolvedPath = path.resolve(filePath);
        const resolvedStorage = path.resolve(config.storagePath);

        // Prevent path traversal
        if (!resolvedPath.startsWith(resolvedStorage + path.sep) && resolvedPath !== resolvedStorage) {
            throw new Error('Invalid file path: path traversal detected');
        }

        if (!fs.existsSync(filePath)) {
            throw new Error('File not found');
        }

        return filePath;
    }

    static async deleteFile(storageKey: string): Promise<void> {
        this.validateStorageKey(storageKey);

        const filePath = path.join(config.storagePath, storageKey);
        const resolvedPath = path.resolve(filePath);
        const resolvedStorage = path.resolve(config.storagePath);

        if (!resolvedPath.startsWith(resolvedStorage + path.sep) && resolvedPath !== resolvedStorage) {
            throw new Error('Invalid file path: path traversal detected');
        }

        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
    }

    static async getFileBuffer(storageKey: string): Promise<Buffer> {
        const filePath = this.getFilePath(storageKey);
        return fs.readFileSync(filePath);
    }
}

export class ResourceService {
    static async create(data: {
        featureId: string;
        filename: string;
        mimeType: string;
        fileSize: number;
        sha256: string;
        targetBundleId: string;
        targetRelativePath: string;
        targetFilename: string;
        storageKey: string;
    }, tx?: PrismaClient) {
        const client = tx ?? db;
        return await client.$transaction(async (prismaTx) => {
            const resource = await prismaTx.resource.create({
                data: {
                    featureId: data.featureId,
                    filename: data.filename,
                    mimeType: data.mimeType,
                    fileSize: data.fileSize,
                    sha256: data.sha256,
                    targetBundleId: data.targetBundleId,
                    targetRelativePath: data.targetRelativePath,
                    targetFilename: data.targetFilename
                }
            });

            await prismaTx.resourceVersion.create({
                data: {
                    resourceId: resource.id,
                    version: '1.0.0',
                    filename: data.filename,
                    storageKey: data.storageKey,
                    fileSize: data.fileSize,
                    sha256: data.sha256,
                    targetBundleId: data.targetBundleId,
                    targetRelativePath: data.targetRelativePath,
                    targetFilename: data.targetFilename
                }
            });

            return resource;
        });
    }

    static async getById(id: string) {
        return await db.resource.findUnique({
            where: { id },
            include: { versions: { orderBy: { createdAt: 'desc' }, take: 1 } }
        });
    }

    static async getResourceWithLatestVersion(id: string) {
        return await db.resource.findUnique({
            where: { id },
            include: {
                feature: { select: { id: true, name: true } },
                versions: {
                    orderBy: { createdAt: 'desc' },
                    take: 1,
                    select: {
                        id: true,
                        version: true,
                        storageKey: true,
                        sha256: true,
                        fileSize: true,
                        targetBundleId: true,
                        targetRelativePath: true,
                        targetFilename: true,
                        releaseNotes: true
                    }
                }
            }
        });
    }

    /**
     * Retrieves full resource with ALL versions for history.
     */
    static async getResourceWithVersions(id: string) {
        return await db.resource.findUnique({
            where: { id },
            include: {
                feature: { select: { id: true, name: true } },
                versions: { orderBy: { createdAt: 'desc' } }
            }
        });
    }

    /**
     * List all resources with their latest version.
     */
    static async list() {
        return await db.resource.findMany({
            include: {
                feature: { select: { id: true, name: true } },
                versions: { orderBy: { createdAt: 'desc' }, take: 1 }
            },
            orderBy: { createdAt: 'desc' }
        });
    }

    /**
     * Create a new version for an existing resource, preserving history.
     *
     * Version numbering rules:
     *  - An explicit `version` (validated as X.Y.Z by resourceVersionSchema)
     *    is rejected when it already exists for this resource (409 upstream).
     *  - Otherwise the next sequential label `1.<count>.0` is derived and
     *    advanced past any existing label, so deleting/adding rows can never
     *    silently collide.
     *  - The duplicate check is repeated INSIDE the transaction to narrow the
     *    race window between concurrent uploads; the DB unique constraint on
     *    (resourceId, version) (migration 20261210200000) fully closes it —
     *    a P2002 from that constraint is mapped to 409 upstream.
     *
     * Storage is NOT touched here: the caller owns the file lifecycle (write
     * before the call, delete on thrown error), keeping old version files on
     * disk because their ResourceVersion rows still reference them.
     */
    static async createVersion(resourceId: string, data: {
        filename: string;
        mimeType?: string;
        storageKey: string;
        fileSize: number;
        sha256: string;
        targetBundleId?: string;
        targetRelativePath?: string;
        targetFilename?: string;
        releaseNotes?: string;
        version?: string;
    }) {
        const resource = await db.resource.findUnique({
            where: { id: resourceId },
            include: { versions: { orderBy: { createdAt: 'desc' } } }
        });
        if (!resource) {
            throw new Error('Resource not found');
        }

        const existing = resource.versions.map(v => v.version);
        let nextVersion: string;
        if (data.version) {
            if (existing.includes(data.version)) {
                throw new Error(`Version already exists: ${data.version}`);
            }
            nextVersion = data.version;
        } else {
            let n = resource.versions.length;
            nextVersion = `1.${n}.0`;
            while (existing.includes(nextVersion)) {
                n += 1;
                nextVersion = `1.${n}.0`;
            }
        }

        return await db.$transaction(async (prismaTx) => {
            // Re-check inside the transaction: two concurrent uploads that
            // derived the same label must not both persist it.
            const clash = await prismaTx.resourceVersion.findFirst({
                where: { resourceId, version: nextVersion }
            });
            if (clash) {
                throw new Error(`Version already exists: ${nextVersion}`);
            }

            const targetBundleId = data.targetBundleId || resource.targetBundleId;
            const targetRelativePath = data.targetRelativePath || resource.targetRelativePath;
            const targetFilename = data.targetFilename || resource.targetFilename;

            // Update main resource record so "latest" metadata (filename,
            // size, hash, destination, mime) matches the newest version.
            const resourceUpdate: any = {
                filename: data.filename,
                fileSize: data.fileSize,
                sha256: data.sha256,
                targetBundleId,
                targetRelativePath,
                targetFilename,
                updatedAt: new Date()
            };
            if (data.mimeType) resourceUpdate.mimeType = data.mimeType;
            await prismaTx.resource.update({
                where: { id: resourceId },
                data: resourceUpdate
            });

            // Create new version entry (history rows are never rewritten)
            const newVersion = await prismaTx.resourceVersion.create({
                data: {
                    resourceId,
                    version: nextVersion,
                    filename: data.filename,
                    storageKey: data.storageKey,
                    fileSize: data.fileSize,
                    sha256: data.sha256,
                    targetBundleId,
                    targetRelativePath,
                    targetFilename,
                    releaseNotes: data.releaseNotes || `Version ${nextVersion} uploaded`
                }
            });

            return newVersion;
        });
    }
}

const DEFAULT_APP_CONFIG = {
  tabs: [
    {
      id: 'home',
      name: 'Início',
      icon: '🏠',
      order: 0,
      elements: [
        { id: 'elem-1', name: 'Anti-Ban Protection', description: 'Advanced kernel telemetry shield active for Free Fire', icon: '🛡️', type: 'toggle', enabled: true, order: 0 },
        // NOTE (Missão 14): these two demo elements used to be type "action"
        // WITHOUT a resourceId, so the iOS client would fall back to the
        // element id, request a nonexistent resource and show a broken
        // Execute button (a "false patch"). They are placeholder content with
        // no package behind them, so they render as passive info instead.
        // Real patches are published from the panel with a real resourceId.
        { id: 'elem-2', name: 'Instant Patch Loader', description: 'Inject memory patches and bundles on startup', icon: '⚡', type: 'info', enabled: true, order: 1 }
      ]
    },
    {
      id: 'cleaner',
      name: 'Limpeza',
      icon: '🧹',
      order: 1,
      elements: [
        { id: 'elem-3', name: 'Cache Cleaner', description: 'Purge temporary game assets and logs', icon: '🗑️', type: 'info', enabled: true, order: 0 }
      ]
    }
  ],
  hero: { imageUrl: '', title: 'ZROK Enterprise v2.0', subtitle: 'Free Fire Advanced Customization & Patch Center' },
  theme: { background: '#0b0f19', cardBackground: '#131c31', textColor: '#f8fafc', secondaryText: '#94a3b8', buttonColor: '#3b82f6', accentColor: '#10b981', borderColor: '#1e293b' }
};

/**
 * Missão 17.2 (ordem publicada): ordena tabs e elementos por `order`
 * (fallback 0; empate por id para determinismo). Aplicada ao ler o config
 * (getConfig), de modo que a API `/config/published` devolve os recursos
 * na ordem declarada pelo painel, independentemente da ordem em que
 * estavam armazenados.
 */
function sortTabsAndElements(cfg: any): void {
  if (!cfg || !Array.isArray(cfg.tabs)) return;
  const cmp = (a: any, b: any) => {
    const ao = typeof a?.order === 'number' ? a.order : 0;
    const bo = typeof b?.order === 'number' ? b.order : 0;
    if (ao !== bo) return ao - bo;
    return a?.id < b?.id ? -1 : (a?.id > b?.id ? 1 : 0);
  };
  cfg.tabs.sort(cmp);
  for (const tab of cfg.tabs) {
    if (Array.isArray(tab.elements)) tab.elements.sort(cmp);
  }
}

function sortAppConfigOrder(cfg: any): void {
  if (!cfg) return;
  if (cfg.draft) sortTabsAndElements(cfg.draft);
  if (cfg.published) sortTabsAndElements(cfg.published);
}

export class ConfigService {
  static async getConfig(): Promise<any> {
    const record = await db.appConfig.findUnique({ where: { id: 'default' } });
    if (!record || !record.config) {
      const defaultStructure = {
        draft: DEFAULT_APP_CONFIG,
        published: DEFAULT_APP_CONFIG,
        publishedVersion: 1,
        publishedAt: new Date().toISOString(),
        devices: []
      };
      return defaultStructure;
    }
    try {
      const parsed = JSON.parse(record.config);
      // Missão 17.2: ordena tabs e elementos por `order` antes de devolver.
      sortAppConfigOrder(parsed);
      if (!parsed.draft) {
        return {
          draft: parsed,
          published: parsed,
          publishedVersion: 1,
          publishedAt: new Date().toISOString(),
          devices: []
        };
      }
      return parsed;
    } catch {
      return {
        draft: DEFAULT_APP_CONFIG,
        published: DEFAULT_APP_CONFIG,
        publishedVersion: 1,
        publishedAt: new Date().toISOString(),
        devices: []
      };
    }
  }

  static async saveDraft(draftData: any): Promise<any> {
    const current = await this.getConfig();
    current.draft = draftData;
    const configString = JSON.stringify(current);
    const record = await db.appConfig.upsert({
      where: { id: 'default' },
      update: { config: configString },
      create: { id: 'default', config: configString }
    });
    return JSON.parse(record.config);
  }

  static async publish(): Promise<any> {
    const current = await this.getConfig();
    current.published = JSON.parse(JSON.stringify(current.draft));
    current.publishedVersion = (current.publishedVersion || 0) + 1;
    current.publishedAt = new Date().toISOString();

    const configString = JSON.stringify(current);
    const record = await db.appConfig.upsert({
      where: { id: 'default' },
      update: { config: configString },
      create: { id: 'default', config: configString }
    });
    return JSON.parse(record.config);
  }

  static async recordDeviceSync(deviceData: { deviceIdentifier: string; platform?: string; appVersion?: string; syncedVersion: number; syncStatus: string }): Promise<any> {
    const current = await this.getConfig();
    if (!current.devices) {
      current.devices = [];
    }
    const idx = current.devices.findIndex((d: any) => d.deviceIdentifier === deviceData.deviceIdentifier);
    const matchesCurrentPublished = deviceData.syncedVersion === (current.publishedVersion || 1);
    const deviceEntry = {
      deviceIdentifier: deviceData.deviceIdentifier,
      platform: deviceData.platform || 'iOS',
      appVersion: deviceData.appVersion || '1.1.1',
      lastSyncedVersion: deviceData.syncedVersion,
      clientReportedStatus: deviceData.syncStatus,
      matchesCurrentPublishedVersion: matchesCurrentPublished,
      lastSyncAt: new Date().toISOString()
    };
    if (idx >= 0) {
      current.devices[idx] = deviceEntry;
    } else {
      current.devices.push(deviceEntry);
    }

    const configString = JSON.stringify(current);
    await db.appConfig.upsert({
      where: { id: 'default' },
      update: { config: configString },
      create: { id: 'default', config: configString }
    });
    return current;
  }

  /**
   * Publish (upsert) a patch element into BOTH draft and published configs.
   * The element id AND resourceId are the permanent Resource id, so the iOS
   * fallback (`elem["resourceId"] ?? elem["id"]`) always resolves to a real
   * resource. `type: "action"` is the iOS type that downloads/applies the
   * package. `publishedVersion` is bumped so devices re-sync.
   */
  static async publishPatchElement(opts: {
    feature: any;
    resource: any;
    version?: string;
    sha256?: string;
    targetBundleId?: string;
    tabId?: string;
  }): Promise<any> {
    const { feature, resource, version, sha256, targetBundleId, tabId } = opts;
    const current: any = await this.getConfig();
    if (!current.draft || !Array.isArray(current.draft.tabs)) {
      current.draft = JSON.parse(JSON.stringify(DEFAULT_APP_CONFIG));
    }
    if (!current.published || !Array.isArray(current.published.tabs)) {
      current.published = JSON.parse(JSON.stringify(current.draft));
    }

    const buildElement = (order: number) => ({
      id: resource.id,
      name: feature.name,
      description: feature.description || undefined,
      icon: feature.iconName || '🧩',
      type: 'action',
      enabled: feature.enabled,
      order,
      resourceId: resource.id,
      // Operational state so the iOS can render Disponível / Em manutenção /
      // Em desenvolvimento (GREEN/YELLOW/RED) without an extra endpoint.
      status: feature.status || 'GREEN',
      // SHA-256 of the published version's file: lets the iOS client verify
      // the downloaded bytes before decoding (transport integrity).
      ...(sha256 ? { sha256 } : {}),
      // Destination metadata: lets the iOS client pre-flight the target
      // container (Etapa 5) BEFORE downloading/applying, and surfaces the
      // intended target in the catalog for operators.
      ...(targetBundleId ? { targetBundleId } : {}),
      ...(version ? { version } : {})
    });

    const upsertInto = (cfg: any) => {
      let targetTab: any = null;
      let existing: any = null;
      for (const t of cfg.tabs) {
        const el = (t.elements || []).find((e: any) => e.resourceId === resource.id || e.id === resource.id);
        if (el) { targetTab = t; existing = el; break; }
      }
      if (!targetTab) {
        targetTab = (tabId && cfg.tabs.find((t: any) => t.id === tabId)) ||
          cfg.tabs.find((t: any) => t.id === 'patches');
        if (!targetTab) {
          targetTab = { id: 'patches', name: 'Patches', icon: '🧩', order: cfg.tabs.length, elements: [] };
          cfg.tabs.push(targetTab);
        }
      }
      if (!Array.isArray(targetTab.elements)) targetTab.elements = [];
      const order = existing ? existing.order : targetTab.elements.length;
      const element = buildElement(order);
      if (existing) {
        const idx = targetTab.elements.indexOf(existing);
        targetTab.elements[idx] = { ...existing, ...element };
      } else {
        targetTab.elements.push(element);
      }
    };

    upsertInto(current.draft);
    upsertInto(current.published);
    current.publishedVersion = (current.publishedVersion || 0) + 1;
    current.publishedAt = new Date().toISOString();

    const configString = JSON.stringify(current);
    await db.appConfig.upsert({
      where: { id: 'default' },
      update: { config: configString },
      create: { id: 'default', config: configString }
    });
    return JSON.parse(configString);
  }

  /**
   * Remove every draft/published element bound to the given resources
   * (safe removal) and bump the version so devices re-sync the catalog.
   * Returns how many elements were removed.
   */
  static async removePatchElements(resourceIds: string[]): Promise<number> {
    if (!resourceIds.length) return 0;
    const record = await db.appConfig.findUnique({ where: { id: 'default' } });
    if (!record || !record.config) return 0;
    let parsed: any;
    try { parsed = JSON.parse(record.config); } catch { return 0; }

    const idSet = new Set(resourceIds);
    let removed = 0;
    const strip = (cfg: any) => {
      if (!cfg || !Array.isArray(cfg.tabs)) return;
      for (const tab of cfg.tabs) {
        if (!Array.isArray(tab.elements)) continue;
        const before = tab.elements.length;
        tab.elements = tab.elements.filter((e: any) => {
          const linked = (e.resourceId && idSet.has(e.resourceId)) || (e.id && idSet.has(e.id));
          return !linked;
        });
        removed += before - tab.elements.length;
      }
    };
    strip(parsed.draft);
    strip(parsed.published);

    if (removed > 0) {
      parsed.publishedVersion = (parsed.publishedVersion || 0) + 1;
      parsed.publishedAt = new Date().toISOString();
      const configString = JSON.stringify(parsed);
      await db.appConfig.update({ where: { id: 'default' }, data: { config: configString } });
    }
    return removed;
  }

  /**
   * Mirror patch metadata onto its published/draft iOS elements so the
   * catalog stays coherent WITHOUT requiring a manual re-publish:
   *  - `enabled` / `status`: availability and operational state;
   *  - `name` / `description` / `icon`: rename and metadata edits.
   * Only fields that are present are applied; `publishedVersion` is bumped
   * only when something actually changed, so devices re-sync on real changes
   * and not on no-op calls.
   */
  static async syncPatchMetadata(resourceIds: string[], patch: {
    enabled?: boolean;
    status?: string;
    name?: string;
    description?: string;
    icon?: string;
  }): Promise<void> {
    if (!resourceIds.length) return;
    const record = await db.appConfig.findUnique({ where: { id: 'default' } });
    if (!record || !record.config) return;
    let parsed: any;
    try { parsed = JSON.parse(record.config); } catch { return; }

    const idSet = new Set(resourceIds);
    let changed = 0;
    const apply = (cfg: any) => {
      if (!cfg || !Array.isArray(cfg.tabs)) return;
      for (const tab of cfg.tabs) {
        if (!Array.isArray(tab.elements)) continue;
        for (const el of tab.elements) {
          const linked = (el.resourceId && idSet.has(el.resourceId)) || (el.id && idSet.has(el.id));
          if (!linked) continue;
          if (typeof patch.enabled === 'boolean' && el.enabled !== patch.enabled) { el.enabled = patch.enabled; changed++; }
          if (typeof patch.status === 'string' && el.status !== patch.status) { el.status = patch.status; changed++; }
          if (typeof patch.name === 'string' && el.name !== patch.name) { el.name = patch.name; changed++; }
          if (typeof patch.description === 'string' && el.description !== patch.description) { el.description = patch.description; changed++; }
          if (typeof patch.icon === 'string' && el.icon !== patch.icon) { el.icon = patch.icon; changed++; }
        }
      }
    };
    apply(parsed.draft);
    apply(parsed.published);

    if (changed > 0) {
      parsed.publishedVersion = (parsed.publishedVersion || 0) + 1;
      parsed.publishedAt = new Date().toISOString();
      const configString = JSON.stringify(parsed);
      await db.appConfig.update({ where: { id: 'default' }, data: { config: configString } });
    }
  }

  /**
   * Missão 17.1 — propagate category availability to the published catalog.
   *
   * A published element does not carry its category, so disabling a category
   * used to leave every element of that category looking "available" in the
   * iOS app while the download gate answered 404. This recomputes each
   * linked element's `enabled` from the SOURCE OF TRUTH (DB): the element is
   * available only when BOTH its category and its feature are enabled, so
   * re-enabling a category restores each feature's own state instead of
   * clobbering it with `true`.
   */
  static async syncCategoryAvailability(category: { id: string, enabled: boolean }): Promise<void> {
    const features = await db.feature.findMany({
      where: { categoryId: category.id },
      include: { resources: { select: { id: true } } },
    });
    if (!features.length) return;

    // resourceId -> whether that patch is allowed (category AND feature)
    const allowedByResource = new Map<string, boolean>();
    for (const f of features) {
      const allowed = category.enabled && f.enabled && !f.deletedAt;
      for (const r of f.resources) allowedByResource.set(r.id, allowed);
    }
    if (!allowedByResource.size) return;

    const record = await db.appConfig.findUnique({ where: { id: 'default' } });
    if (!record || !record.config) return;
    let parsed: any;
    try { parsed = JSON.parse(record.config); } catch { return; }

    let changed = 0;
    const apply = (cfg: any) => {
      if (!cfg || !Array.isArray(cfg.tabs)) return;
      for (const tab of cfg.tabs) {
        if (!Array.isArray(tab.elements)) continue;
        for (const el of tab.elements) {
          const resourceId = (el.resourceId as string) || (el.id as string);
          if (!resourceId || !allowedByResource.has(resourceId)) continue;
          const next = allowedByResource.get(resourceId)!;
          if (el.enabled !== next) { el.enabled = next; changed++; }
        }
      }
    };
    apply(parsed.draft);
    apply(parsed.published);

    if (changed > 0) {
      parsed.publishedVersion = (parsed.publishedVersion || 0) + 1;
      parsed.publishedAt = new Date().toISOString();
      await db.appConfig.update({ where: { id: 'default' }, data: { config: JSON.stringify(parsed) } });
    }
  }
}
