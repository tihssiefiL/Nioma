import {
  ProtectedStorageError,
  type ProtectedFileStorage,
} from './protected-file-storage.ts'
import type {
  TodoPersistence,
  TodoPersistenceReadResult,
  TodoStoreShape,
} from '../services/project-todo-store.ts'
import type {
  SchedulePersistence,
  ScheduleFile,
  SchedulePersistenceReadResult,
} from '../services/schedule-store.ts'

function errorFields(error: unknown): {
  code: string
  message: string
  retryable: boolean
  recoveryRequired: boolean
} {
  if (error instanceof ProtectedStorageError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      recoveryRequired: error.recoveryRequired,
    }
  }
  if (error instanceof SyntaxError) {
    return {
      code: 'STORE_CORRUPT',
      message: '加密文档 JSON 格式无效',
      retryable: false,
      recoveryRequired: true,
    }
  }
  return {
    code: 'STORE_READ_FAILED',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
    recoveryRequired: false,
  }
}

export function createTodoPersistence(storage: ProtectedFileStorage): TodoPersistence {
  return {
    read(): TodoPersistenceReadResult {
      try {
        const value = storage.readJsonOrNull<TodoStoreShape>('todos.json')
        if (value === null) return { kind: 'missing' }
        return { kind: 'ok', value }
      } catch (error) {
        return { kind: 'error', error: errorFields(error) }
      }
    },
    write(value: TodoStoreShape): void {
      storage.writeJson('todos.json', value)
    },
  }
}

export function createBlockedTodoPersistence(storage: ProtectedFileStorage): TodoPersistence {
  return {
    read(): TodoPersistenceReadResult {
      try {
        storage.list()
      } catch (error) {
        return { kind: 'error', error: errorFields(error) }
      }
      return {
        kind: 'error',
        error: {
          code: 'STORAGE_BLOCKED',
          message: '加密存储启动门禁已阻止读取项目待办',
          retryable: false,
          recoveryRequired: true,
        },
      }
    },
    write(): void {
      try {
        storage.list()
      } catch (error) {
        throw error
      }
      throw new ProtectedStorageError('STORAGE_BLOCKED', '加密存储启动门禁已阻止写入项目待办', {
        recoveryRequired: true,
      })
    },
  }
}

export function createSchedulePersistence(storage: ProtectedFileStorage): SchedulePersistence {
  return {
    read(): SchedulePersistenceReadResult {
      try {
        const value = storage.readJsonOrNull<ScheduleFile>('schedules.json')
        if (value === null) return { kind: 'missing' }
        return { kind: 'ok', value }
      } catch (error) {
        return { kind: 'error', error: errorFields(error) }
      }
    },
    write(value: ScheduleFile): void {
      storage.writeJson('schedules.json', value)
    },
  }
}

export function createBlockedSchedulePersistence(storage: ProtectedFileStorage): SchedulePersistence {
  return {
    read(): SchedulePersistenceReadResult {
      try {
        storage.list()
      } catch (error) {
        return { kind: 'error', error: errorFields(error) }
      }
      return {
        kind: 'error',
        error: {
          code: 'STORAGE_BLOCKED',
          message: '加密存储启动门禁已阻止读取定时任务',
          retryable: false,
          recoveryRequired: true,
        },
      }
    },
    write(): void {
      try {
        storage.list()
      } catch (error) {
        throw error
      }
      throw new ProtectedStorageError('STORAGE_BLOCKED', '加密存储启动门禁已阻止写入定时任务', {
        recoveryRequired: true,
      })
    },
  }
}
