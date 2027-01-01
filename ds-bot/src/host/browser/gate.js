import { AsyncLocalStorage } from 'node:async_hooks'

export const gateScope = new AsyncLocalStorage()
export const callContextScope = new AsyncLocalStorage()
