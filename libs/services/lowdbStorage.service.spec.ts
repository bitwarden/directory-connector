/**
 * @jest-environment node
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { LogService } from "@/libs/abstractions/log.service";
import { SecureStorageKeys, StorageKeys } from "@/libs/models/state.model";
import { LowdbStorageService } from "@/libs/services/lowdbStorage.service";
import {
  DefaultStateService,
  StateMigrator,
} from "@/libs/services/state-service/default-state.service";

jest.mock("lowdb", () => ({
  LowSync: class LowSync<T> {
    data: T;
    constructor(
      private adapter: { read(): T | null; write(data: T): void } | undefined,
      defaultData: T,
    ) {
      this.data = defaultData;
    }
    read() {
      const data = this.adapter?.read();
      if (data) {
        this.data = data;
      }
    }
    write() {
      if (this.data) {
        this.adapter?.write(this.data);
      }
    }
  },
}));

jest.mock("lowdb/node", () => ({
  JSONFileSync: class JSONFileSync<T> {
    private tempFilename: string;
    constructor(private filename: string) {
      this.tempFilename = path.join(path.dirname(filename), `.${path.basename(filename)}.tmp`);
    }
    read(): T | null {
      try {
        const raw = fs.readFileSync(this.filename, "utf-8");
        return raw ? (JSON.parse(raw) as T) : null;
      } catch (e: any) {
        if (e.code === "ENOENT") {
          return null;
        }
        throw e;
      }
    }
    write(data: T) {
      fs.writeFileSync(this.tempFilename, JSON.stringify(data, null, 2));
      fs.renameSync(this.tempFilename, this.filename);
    }
  },
}));

function makeLogService(): LogService {
  return {
    debug: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    write: jest.fn(),
    time: jest.fn(),
    timeEnd: jest.fn(),
  };
}

function makeNoopMigrator(): StateMigrator {
  return {
    needsMigration: jest.fn().mockResolvedValue(false),
    migrate: jest.fn().mockResolvedValue(undefined),
    stampVersion: jest.fn().mockResolvedValue(undefined),
  };
}

describe("LowdbStorageService", () => {
  let tempDir: string;
  let logService: LogService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bwdc-lowdb-spec-"));
    logService = makeLogService();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("with file locking enabled (plaintext secrets mode)", () => {
    it("clears all five auth tokens via DefaultStateService.clearAuthTokens without lock contention", async () => {
      const storage = new LowdbStorageService(logService, null, tempDir, false, true);
      await storage.init();

      const stateService = new DefaultStateService(
        storage,
        storage,
        logService,
        makeNoopMigrator(),
        false,
      );

      for (let round = 0; round < 5; round++) {
        await stateService.setOrganizationId("org-123");
        await stateService.setAccessToken(`access-token-${round}`);
        await stateService.setRefreshToken(`refresh-token-${round}`);
        await stateService.setApiKeyClientId("organization.org-123");
        await stateService.setApiKeyClientSecret(`client-secret-${round}`);
        await storage.save(SecureStorageKeys.twoFactorToken, `2fa-token-${round}`);

        await expect(stateService.clearAuthTokens()).resolves.toBeUndefined();

        const persisted = JSON.parse(fs.readFileSync(path.join(tempDir, "data.json"), "utf8"));
        expect(persisted[SecureStorageKeys.accessToken]).toBeUndefined();
        expect(persisted[SecureStorageKeys.refreshToken]).toBeUndefined();
        expect(persisted[SecureStorageKeys.apiKeyClientId]).toBeUndefined();
        expect(persisted[SecureStorageKeys.apiKeyClientSecret]).toBeUndefined();
        expect(persisted[SecureStorageKeys.twoFactorToken]).toBeUndefined();
        expect(persisted[StorageKeys.organizationId]).toBe("org-123");
        expect(fs.existsSync(path.join(tempDir, "data.json.lock"))).toBe(false);
      }
    });

    it("serializes concurrent writes and removals on the same instance without losing updates", async () => {
      const storage = new LowdbStorageService(logService, null, tempDir, false, true);
      await storage.init();

      const keys = Array.from({ length: 10 }, (_, i) => `key_${i}` as any);
      await Promise.all(keys.map((key, i) => storage.save(key, `value_${i}`)));

      for (let i = 0; i < keys.length; i++) {
        expect(await storage.get(keys[i])).toBe(`value_${i}`);
      }

      await Promise.all(keys.map((key) => storage.remove(key)));

      const persisted = JSON.parse(fs.readFileSync(path.join(tempDir, "data.json"), "utf8"));
      for (const key of keys) {
        expect(persisted[key]).toBeUndefined();
      }
      expect(fs.existsSync(path.join(tempDir, "data.json.lock"))).toBe(false);
    });

    it("serializes concurrent operations across multiple instances targeting the same data file", async () => {
      const first = new LowdbStorageService(logService, null, tempDir, false, true);
      const second = new LowdbStorageService(logService, null, tempDir, false, true);
      await first.init();
      await second.init();

      await Promise.all([
        first.save(StorageKeys.organizationId, "org-1"),
        second.save(StorageKeys.entityId, "entity-1"),
        first.save(SecureStorageKeys.accessToken, "token-1"),
        second.save(SecureStorageKeys.refreshToken, "refresh-1"),
        first.save(SecureStorageKeys.apiKeyClientId, "client-1"),
        second.save(SecureStorageKeys.apiKeyClientSecret, "secret-1"),
      ]);

      const persisted = JSON.parse(fs.readFileSync(path.join(tempDir, "data.json"), "utf8"));
      expect(persisted[StorageKeys.organizationId]).toBe("org-1");
      expect(persisted[StorageKeys.entityId]).toBe("entity-1");
      expect(persisted[SecureStorageKeys.accessToken]).toBe("token-1");
      expect(persisted[SecureStorageKeys.refreshToken]).toBe("refresh-1");
      expect(persisted[SecureStorageKeys.apiKeyClientId]).toBe("client-1");
      expect(persisted[SecureStorageKeys.apiKeyClientSecret]).toBe("secret-1");
    });

    it("continues processing subsequent operations after an action throws", async () => {
      class FaultyLowdbStorageService extends LowdbStorageService {
        runLocked<T>(action: () => T): Promise<T> {
          return this.lockDbFile(action);
        }
      }

      const storage = new FaultyLowdbStorageService(logService, null, tempDir, false, true);
      await storage.init();

      const failingOp = storage.runLocked(() => {
        throw new Error("simulated failure");
      });
      const succeedingSave = storage.save(StorageKeys.organizationId, "org-after-error");

      await expect(failingOp).rejects.toThrow("simulated failure");
      await expect(succeedingSave).resolves.toBeUndefined();
      expect(await storage.get(StorageKeys.organizationId)).toBe("org-after-error");
      expect(fs.existsSync(path.join(tempDir, "data.json.lock"))).toBe(false);
    });

    it("finishes writing defaults before init resolves", async () => {
      const defaults = { [StorageKeys.locale]: "en" };
      const storage = new LowdbStorageService(logService, defaults, tempDir, false, true);

      await storage.init();

      expect(fs.existsSync(path.join(tempDir, "data.json.lock"))).toBe(false);
      const persisted = JSON.parse(fs.readFileSync(path.join(tempDir, "data.json"), "utf8"));
      expect(persisted[StorageKeys.locale]).toBe("en");
      expect(await storage.get(StorageKeys.locale)).toBe("en");
    });
  });
});
