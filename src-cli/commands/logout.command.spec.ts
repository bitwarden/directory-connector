/**
 * @jest-environment node
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { mock } from "jest-mock-extended";

import { AuthService } from "@/libs/abstractions/auth.service";
import { LogService } from "@/libs/abstractions/log.service";
import { SecureStorageKeys, StorageKeys } from "@/libs/models/state.model";
import { LowdbStorageService } from "@/libs/services/lowdbStorage.service";
import {
  DefaultStateService,
  StateMigrator,
} from "@/libs/services/state-service/default-state.service";

import { LogoutCommand } from "./logout.command";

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

describe("LogoutCommand", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bwdc-logout-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("logs out cleanly and clears all auth tokens when using plaintext secrets", async () => {
    const logService = makeLogService();
    const storageService = new LowdbStorageService(logService, null, tempDir, false, true);
    await storageService.init();

    const stateService = new DefaultStateService(
      storageService,
      storageService,
      logService,
      makeNoopMigrator(),
      false,
    );

    await stateService.setOrganizationId("org-id");
    await stateService.setEntityId("org-id");
    await stateService.setAccessToken("access-token");
    await stateService.setRefreshToken("refresh-token");
    await stateService.setApiKeyClientId("organization.org-id");
    await stateService.setApiKeyClientSecret("client-secret");
    await storageService.save(SecureStorageKeys.twoFactorToken, "two-factor-token");

    const authService = mock<AuthService>();
    const logoutCommand = new LogoutCommand(authService, async () => {
      await stateService.clearAuthTokens();
    });

    const response = await logoutCommand.run();

    expect(response).toMatchObject({
      success: true,
      data: {
        title: "You have logged out.",
      },
    });
    expect(authService.logOut).toHaveBeenCalledTimes(1);

    const data = JSON.parse(fs.readFileSync(path.join(tempDir, "data.json"), "utf8"));
    expect(data[SecureStorageKeys.accessToken]).toBeUndefined();
    expect(data[SecureStorageKeys.refreshToken]).toBeUndefined();
    expect(data[SecureStorageKeys.apiKeyClientId]).toBeUndefined();
    expect(data[SecureStorageKeys.apiKeyClientSecret]).toBeUndefined();
    expect(data[SecureStorageKeys.twoFactorToken]).toBeUndefined();
    expect(data[StorageKeys.organizationId]).toBe("org-id");
  });
});
