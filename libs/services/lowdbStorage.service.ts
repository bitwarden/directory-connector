import * as path from "path";

import * as lock from "proper-lockfile";

import { LogService } from "@/libs/abstractions/log.service";
import { LowdbStorageService as LowdbStorageServiceBase } from "@/libs/services/baseLowdbStorage.service";
import { Utils } from "@/libs/utils/utils";

export class LowdbStorageService extends LowdbStorageServiceBase {
  private static lockQueues = new Map<string, Promise<void>>();

  constructor(
    logService: LogService,
    defaults?: any,
    dir?: string,
    allowCache = false,
    private requireLock = false,
  ) {
    super(logService, defaults, dir, allowCache);
  }

  protected async lockDbFile<T>(action: () => T): Promise<T> {
    if (this.requireLock && !Utils.isNullOrWhitespace(this.dataFilePath)) {
      const resolvedPath = path.resolve(this.dataFilePath);
      const previous = LowdbStorageService.lockQueues.get(resolvedPath) ?? Promise.resolve();

      const current = previous
        .catch((): void => {})
        .then(async () => {
          this.logService.info("acquiring db file lock");
          const release = await lock.lock(this.dataFilePath, { retries: 3 });
          try {
            return await action();
          } finally {
            await release();
          }
        });

      const queueTail = current.then(
        (): void => {},
        (): void => {},
      );
      LowdbStorageService.lockQueues.set(resolvedPath, queueTail);

      try {
        return await current;
      } finally {
        if (LowdbStorageService.lockQueues.get(resolvedPath) === queueTail) {
          LowdbStorageService.lockQueues.delete(resolvedPath);
        }
      }
    } else {
      return action();
    }
  }
}
