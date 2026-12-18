import type { TastyApi } from '@shared/ipc'

declare global {
  interface Window {
    tasty: TastyApi
  }
}

export const tasty: TastyApi = window.tasty
